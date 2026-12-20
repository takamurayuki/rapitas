/**
 * verified-kill
 *
 * 停止対象の PID・起動時刻・実行ファイル名を照合し、結果を監査に記録する。
 *
 * Why: a PID remembered earlier can be handed to an unrelated process after
 * the original exits. On 2026-11-27 explorer.exe was killed with its whole
 * tree, consistent with `taskkill /F /T /PID <stale pid>`.
 *
 * Not responsible for choosing candidates (callers do), only for refusing the
 * wrong ones and expanding a tree safely. Dependency-free CommonJS so the
 * backend (TS), dev.js and the frontend/start scripts share it.
 */
'use strict';

const table = require('./process-table.cjs');
const audit = require('./kill-audit.cjs');
const ownerWatch = require('./owner-watch.cjs');
const backendPolicy = require('./backend-policy.cjs');
const spawns = require('./spawn-registry.cjs');
const { normExe, identityMismatch, birthsMatch } = require('./decide/identity.cjs');
const { ALWAYS_PROTECTED_NAMES } = require('./decide/protection.cjs');
const { outcomeOf, usesStrictBirth, decideKillTargets } = require('./decide/decide-targets.cjs');
const { finish, defaultWarn } = require('./decide/report.cjs');

function resolveDeps(deps) {
  return {
    readTableSync: table.readTableSync,
    readTable: table.readTable,
    executeSync: table.executeKillsSync,
    execute: table.executeKills,
    audit: audit.appendKillAudit,
    warn: defaultWarn,
    now: Date.now,
    ...deps,
  };
}

function refusal(request, why) {
  return {
    ...backendPolicy.effectiveBackendPolicyMeta(request),
    kill: [],
    outcomes: (request.targets || []).map((t) =>
      outcomeOf(
        t.spec || 'target',
        t.pid,
        null,
        request.requirePortOwners || request.unverifiedAs === 'unresolved'
          ? 'unresolved'
          : 'refused',
        why,
      ),
    ),
  };
}

function remaining(request, d) {
  const timeout = request.timeoutMs || 15_000;
  if (request.deadlineMs == null) return timeout;
  return Math.max(0, Math.min(timeout, request.deadlineMs - d.now()));
}

// NOTE: the spawn registry only knows this process's own children, so it says
// nothing about the ancestors of any other selfPid.
function spawnedByCaller(request) {
  if ((request.selfPid ?? process.pid) !== process.pid) return undefined;
  return (pid) => spawns.spawnRecordForPid(pid) !== null;
}

function decide(request, tbl) {
  if (tbl?.portOwnersKnown === false || (request.requirePortOwners && !knownPortOwners(tbl)))
    return portRefusal(request, tbl);
  return decideKillTargets(
    request,
    tbl && tbl.rows,
    new Set(request.protectedPids || []),
    (tbl && tbl.portOwners) || [],
    spawnedByCaller(request),
  );
}

function knownPortOwners(tbl) {
  return (
    tbl?.portOwnersKnown === true &&
    Array.isArray(tbl.portOwners) &&
    tbl.portOwners.every((pid) => Number.isSafeInteger(pid) && pid > 0)
  );
}

function portRefusal(request, tbl) {
  const decision = refusal({ ...request, requirePortOwners: true }, 'port-owners-unavailable');
  if (!decision.outcomes.length)
    decision.outcomes.push(
      outcomeOf('port-3001', 0, null, 'unresolved', 'port-owners-unavailable'),
    );
  const byPid = new Map((tbl?.rows || []).map((row) => [row.pid, row]));
  decision.outcomes = decision.outcomes.map((o) =>
    outcomeOf(o.spec, o.pid, byPid.get(o.pid), o.result, o.why),
  );
  return decision;
}

function executionTargets(decision) {
  return decision.kill.map((row) => {
    const expected = decision.expected.get(row.pid) || row;
    return { pid: row.pid, birth: expected.birth, exe: normExe(expected.exe) };
  });
}

function executionOptions(request) {
  return {
    strictBirth: usesStrictBirth(request),
    requirePortOwners: request.requirePortOwners === true || request.source === 'runtime-smoke',
    recheckPortPerTarget: request.requirePortOwners === true,
    unresolvedIdentity: request.unverifiedAs === 'unresolved',
  };
}

/**
 * Kill identity-verified targets synchronously (exit handlers, sync callers).
 *
 * @param {object} request - See {@link decideKillTargets}; plus source, reason,
 *        kind, command, protectedPids, backendPolicy (default 'protect';
 *        see backend-policy.cjs), unverifiedAs, deadlineMs, timeoutMs, table,
 *        dataDir / 停止の要求
 * @param {object} [deps] - Injectable table reader, executor, audit, warn, now / 注入
 * @returns {{killed: number[], targets: Array<object>}} Outcome / 結果
 */
function verifiedKillSync(request, deps = {}) {
  const d = resolveDeps(deps);
  if (!request.targets?.length)
    return request.requirePortOwners && !knownPortOwners(request.table)
      ? finish(request, portRefusal(request, request.table), [], d)
      : { killed: [], targets: [] };
  if (remaining(request, d) <= 0)
    return finish(request, refusal(request, 'budget-exceeded'), [], d);
  let tbl = request.requirePortOwners ? null : request.table || null;
  if (!tbl) {
    try {
      tbl = d.readTableSync({
        withPort: true,
        timeoutMs: remaining(request, d),
      });
    } catch {
      tbl = null;
    }
  }
  const decision = decide(request, tbl);
  const left = remaining(request, d);
  if (!decision.kill.length) return finish(request, decision, [], d);
  if (left <= 0) return finish(request, refusal(request, 'budget-exceeded'), [], d);
  const targets = executionTargets(decision);
  const opts = executionOptions(request);
  const executed = d.executeSync(targets, left, opts);
  return finish(request, decision, executed, d, table.killCommand(targets, opts));
}

/**
 * Async variant of {@link verifiedKillSync}; never blocks the event loop.
 *
 * @param {object} request - Kill request / 停止の要求
 * @param {object} [deps] - Injectable pieces / 注入
 * @returns {Promise<{killed: number[], targets: Array<object>}>} Outcome / 結果
 */
async function verifiedKill(request, deps = {}) {
  const d = resolveDeps(deps);
  if (!request.targets?.length)
    return request.requirePortOwners && !knownPortOwners(request.table)
      ? finish(request, portRefusal(request, request.table), [], d)
      : { killed: [], targets: [] };
  if (remaining(request, d) <= 0)
    return finish(request, refusal(request, 'budget-exceeded'), [], d);
  let tbl = request.requirePortOwners ? null : request.table || null;
  if (!tbl) {
    try {
      tbl = await d.readTable({
        withPort: true,
        timeoutMs: remaining(request, d),
      });
    } catch {
      tbl = null;
    }
  }
  const decision = decide(request, tbl);
  if (!decision.kill.length) return finish(request, decision, [], d);
  const left = remaining(request, d);
  if (left <= 0) return finish(request, refusal(request, 'budget-exceeded'), [], d);
  const targets = executionTargets(decision);
  const opts = executionOptions(request);
  const executed = await d.execute(targets, left, opts);
  return finish(request, decision, executed, d, table.killCommand(targets, opts));
}

/**
 * Descendants of `rootPid` in a table, following only children born no earlier
 * than their parent. Used to remember a tree before its middle links exit.
 *
 * @param {Array<object>} rows - Process table / プロセス表
 * @param {number} rootPid - Root / 起点
 * @returns {Array<{pid: number, birth: string, exe: string, cmd: string}>} Identities / 身元
 */
function listDescendants(rows, rootPid) {
  const root = rows.find((r) => r.pid === rootPid);
  if (!root) return [];
  const decision = decideKillTargets({ targets: [root], tree: true, selfPid: -1 }, rows, new Set());
  return decision.kill
    .filter((r) => r.pid !== rootPid)
    .map((r) => ({ pid: r.pid, birth: r.birth, exe: r.exe, cmd: r.cmd }));
}

/**
 * Read one process's identity, or null when the PID does not exist.
 *
 * @param {number} pid - Process id / PID
 * @returns {Promise<{pid: number, birth: string, exe: string} | null>} Identity / 身元
 * @throws {Error} When the table cannot be read / 読み取りに失敗したとき
 */
function readIdentity(pid) {
  // Batched: requests within 200 ms share one table read (spawn-registry.cjs).
  return spawns.readIdentityBatched(pid);
}

/**
 * Synchronous {@link readIdentity}.
 *
 * @param {number} pid - Process id / PID
 * @returns {object | null} Row / 行
 * @throws {Error} When the table cannot be read / 読み取りに失敗したとき
 */
function readIdentitySync(pid) {
  const t = table.readTableSync({ pids: [pid], timeoutMs: 8_000 });
  return t.rows.find((r) => r.pid === pid) || null;
}

module.exports = {
  BACKEND_STOP_SOURCES: backendPolicy.BACKEND_STOP_SOURCES,
  ALLOW_OWN_BACKEND: backendPolicy.ALLOW_OWN_BACKEND,
  ALWAYS_PROTECTED_NAMES,
  normExe,
  birthsMatch,
  identityMismatch,
  decideKillTargets,
  verifiedKillSync,
  verifiedKill,
  listDescendants,
  recordSpawnIdentity: spawns.recordSpawnIdentity,
  recordSpawnIdentitySync: spawns.recordSpawnIdentitySync,
  getSpawnIdentity: spawns.getSpawnIdentity,
  awaitSpawnIdentity: spawns.awaitSpawnIdentity,
  spawnIdentity: spawns.spawnIdentity,
  spawnRecordForPid: spawns.spawnRecordForPid,
  readIdentityBatched: spawns.readIdentityBatched,
  READ_ASYNC_TIMEOUT_MS: spawns.READ_ASYNC_TIMEOUT_MS,
  READ_BATCH_MS: spawns.READ_BATCH_MS,
  readIdentity,
  readIdentitySync,
  bindChildProcess: table.bindChildProcess,
  readTableSync: table.readTableSync,
  readTable: table.readTable,
  knownPortOwners,
  msToTicks: table.msToTicks,
  ticksToMs: table.ticksToMs,
  redactSecrets: audit.redactSecrets,
  appendKillAudit: audit.appendKillAudit,
  auditDir: audit.auditDir,
  pruneOldAudits: audit.pruneOldAudits,
  ...ownerWatch,
};
