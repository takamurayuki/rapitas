/**
 * verified-kill
 *
 * The one place rapitas force-kills a process by PID. Every kill names the
 * target's identity (exact birth, or a birth window, plus optionally the
 * executable name and command line); a target whose current identity does not
 * match is refused and logged, never killed. Also writes the kill audit.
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

const path = require('path');
const table = require('./process-table.cjs');
const audit = require('./kill-audit.cjs');
const ownerWatch = require('./owner-watch.cjs');
const backendPolicy = require('./backend-policy.cjs');
const spawns = require('./spawn-registry.cjs');

/** Never killed, even when their identity matches: they were the 2026-11-27 casualties. */
const ALWAYS_PROTECTED_NAMES = new Set([
  'explorer',
  'dwm',
  'csrss',
  'winlogon',
  'wininit',
  'services',
  'svchost',
  'lsass',
  'sihost',
  // NOTE: The terminal hosts are protected whatever their parent: a Terminal
  // started from a shortcut or a Start-menu tile is not explorer's child.
  'windowsterminal',
  'openconsole',
]);
/** conhost is protected when it belongs to the user's shell (parent explorer). */
const CONSOLE_HOST_NAMES = new Set(['conhost']);
/** Births within 1 s match: Process.StartTime and CIM CreationDate round differently. */
const BIRTH_TOLERANCE_TICKS = 10_000_000n;

/**
 * Normalise an executable name for comparison (basename, lower case, no .exe).
 *
 * @param {string} exe - Name or path / 名前またはパス
 * @returns {string} Normalised name / 正規化した名前
 */
function normExe(exe) {
  const base = path.win32.basename(path.posix.basename(String(exe || ''))).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

/**
 * Why a recorded identity does not match the current row, or null when it does.
 *
 * @param {object} id - Recorded identity / 記録した身元
 * @param {object} row - Current table row / 現在の行
 * @returns {string | null} Mismatch reason / 不一致の理由
 */
function identityMismatch(id, row, strictBirth = false) {
  if (!/^\d+$/.test(id.birth || '')) return 'no-identity';
  if (strictBirth ? id.birth !== row.birth : !birthsMatch(id.birth, row.birth))
    return 'birth-mismatch';
  if (!normExe(id.exe) || !normExe(row.exe)) return 'missing-exe';
  if (normExe(id.exe) !== normExe(row.exe)) return 'exe-mismatch';
  if (id.cmd && id.cmd !== row.cmd) return 'cmd-mismatch';
  return null;
}

/**
 * Whether two births (UTC ticks) are the same process start, within 1 s.
 *
 * @param {string} a - Birth / 起動時刻
 * @param {string} b - Birth / 起動時刻
 * @returns {boolean} True when within the tolerance / 1 秒以内なら true
 */
function birthsMatch(a, b) {
  if (!/^\d+$/.test(String(a || '')) || !/^\d+$/.test(String(b || ''))) return false;
  const d = BigInt(a) - BigInt(b);
  return (d < 0n ? -d : d) <= BIRTH_TOLERANCE_TICKS;
}

function ancestorsOf(byPid, pid) {
  const out = new Set();
  let cur = byPid.get(pid);
  while (cur && cur.ppid > 0 && !out.has(cur.ppid)) {
    out.add(cur.ppid);
    cur = byPid.get(cur.ppid);
  }
  return out;
}

function protectionReason(row, byPid, protectedPids, sparePids) {
  if (protectedPids.has(row.pid)) return 'protected-pid';
  if (sparePids.has(row.pid)) return 'spared';
  const name = normExe(row.exe);
  if (ALWAYS_PROTECTED_NAMES.has(name)) return 'protected-name';
  if (CONSOLE_HOST_NAMES.has(name)) {
    const parent = byPid.get(row.ppid);
    if (parent && normExe(parent.exe) === 'explorer') return 'protected-console';
  }
  return null;
}

function bornNotBefore(child, parent) {
  if (!/^\d+$/.test(child.birth) || !/^\d+$/.test(parent.birth)) return false;
  return BigInt(child.birth) >= BigInt(parent.birth);
}

function outcomeOf(spec, pid, row, result, why) {
  return {
    spec,
    pid,
    name: row ? row.exe : '',
    birth: row ? row.birth : '',
    result,
    ...(why ? { why } : {}),
  };
}

/**
 * Decide which targets may be killed. Pure.
 *
 * Rules: every target must match its recorded identity; protected processes
 * (`protectedPids`, the caller and its ancestors, system names) are refused;
 * with `tree`, descendants are followed only when a child was born no earlier
 * than its parent, so a reused parent PID never drags in unrelated processes.
 *
 * @param {object} request - Kill request / 停止の要求
 * @param {Array<object>} request.targets - Identities to kill / 対象の身元
 * @param {boolean} [request.tree] - Also kill descendants / 子孫も止める
 * @param {number} [request.selfPid] - Caller pid (protected with ancestors) / 呼び出し元
 * @param {Iterable<number>} [request.sparePids] - Never kill (live agents) / 除外
 * @param {Array<object> | null} rows - Process table, or null when unreadable / プロセス表
 * @param {Set<number>} [protectedPids] - Extra protected pids / 追加の保護 PID
 * @param {Iterable<number>} [portOwners] - Backend-port listeners / backend のポートの持ち主
 * @returns {{kill: Array<object>, outcomes: Array<object>, backendPolicy: string, backendPolicyWhy?: string}} Decision / 判定
 */
function decideKillTargets(request, rows, protectedPids = new Set(), portOwners = []) {
  const targets = request.targets || [];
  const { policy, why: policyWhy } = backendPolicy.effectiveBackendPolicy(request);
  const meta = { backendPolicy: policy, ...(policyWhy ? { backendPolicyWhy: policyWhy } : {}) };
  // NOTE: `unverifiedAs: 'unresolved'` (strict callers, B9/Playwright) records
  // "could not verify" as unresolved rather than as a protection refusal.
  const unverified = request.unverifiedAs === 'unresolved' ? 'unresolved' : 'refused';
  if (!rows) {
    return {
      kill: [],
      outcomes: targets.map((t) =>
        outcomeOf(t.spec || 'target', t.pid, null, unverified, 'table-unavailable'),
      ),
      ...meta,
    };
  }
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const ports = new Set(portOwners);
  const lineage =
    policy === backendPolicy.PROTECT ? backendPolicy.backendLineage(byPid, ports) : new Set();
  const backendReason = (r) => {
    if (policy === backendPolicy.PROTECT) {
      return lineage.has(r.pid) ? policyWhy || 'protected-backend' : null;
    }
    if (!ports.has(r.pid)) return null;
    return r.cmd ? backendPolicy.notOwnBackend(r) : 'not-own-backend';
  };
  const selfPid = request.selfPid ?? process.pid;
  const prot = new Set([...protectedPids, selfPid, ...ancestorsOf(byPid, selfPid)]);
  const spare = new Set(request.sparePids || []);
  const kill = [];
  const outcomes = [];
  const expected = new Map();
  for (const t of targets) {
    const spec = t.spec || 'target';
    if (expected.has(t.pid)) continue;
    const row = byPid.get(t.pid);
    if (!row) {
      outcomes.push(outcomeOf(spec, t.pid, null, 'gone'));
      continue;
    }
    const mismatch = identityMismatch(t, row, request.strictBirth);
    // A missing expectation still cannot authorize a stop. If the current
    // process is protected independently, report that reason.
    const protectedWhy =
      !mismatch || mismatch === 'missing-exe'
        ? protectionReason(row, byPid, prot, spare) || backendReason(row)
        : null;
    if (protectedWhy || mismatch) {
      outcomes.push(
        outcomeOf(
          spec,
          t.pid,
          row,
          protectedWhy ? 'refused' : unverified,
          protectedWhy || mismatch,
        ),
      );
      continue;
    }
    expected.set(row.pid, t);
    kill.push(row);
    outcomes.push(outcomeOf(spec, t.pid, row, 'pending'));
  }
  if (request.tree) {
    // 身元不一致などで拒否した PID を、別の枝から停止候補に戻さない。
    const visited = new Set(outcomes.map(({ pid }) => pid));
    const children = new Map();
    for (const r of rows) {
      const list = children.get(r.ppid);
      if (list) list.push(r);
      else children.set(r.ppid, [r]);
    }
    const queue = [...kill];
    while (queue.length) {
      const parent = queue.shift();
      for (const child of children.get(parent.pid) || []) {
        if (visited.has(child.pid) || child.pid === parent.pid) continue;
        // NOTE: parent ids survive the parent's exit; a child older than its
        // "parent" belongs to an earlier holder of that PID.
        if (!bornNotBefore(child, parent) || !normExe(child.exe)) continue;
        const why = protectionReason(child, byPid, prot, spare) || backendReason(child);
        if (why) {
          outcomes.push(outcomeOf('descendant', child.pid, child, 'refused', why));
          continue;
        }
        visited.add(child.pid);
        kill.push(child);
        outcomes.push(outcomeOf('descendant', child.pid, child, 'pending'));
        queue.push(child);
      }
    }
  }
  return { kill, outcomes, expected, ...meta };
}

function summarize(request, decision) {
  const pids = decision.kill.map((r) => r.pid).join(',') || '-';
  const summary = `verified-kill handles pid=${pids} source=${request.source || 'unknown'}${request.tree ? ' tree' : ''}`;
  return request.command || (request.reason ? `${request.reason} | ${summary}` : summary);
}

function hostRole(request) {
  return (
    request.role || process.env.RAPITAS_PROCESS_ROLE || path.basename(process.argv[1] || 'node')
  );
}

function finish(request, decision, executed, deps, command) {
  const byPid = new Map(executed.map((e) => [e.pid, e]));
  const targets = decision.outcomes.map((o) => {
    if (o.result !== 'pending') return o;
    const e = byPid.get(o.pid) || { result: 'refused', why: 'not-executed' };
    return { ...o, result: e.result, ...(e.why ? { why: e.why } : {}) };
  });
  const result = {
    killed: targets.filter((t) => t.result === 'killed').map((t) => t.pid),
    targets,
  };
  if (targets.length === 0) return result;
  const entry = {
    ts: new Date(deps.now()).toISOString(),
    kind: request.kind || 'self',
    source: request.source || 'unknown',
    reason: request.reason || '',
    command: command || summarize(request, decision),
    backendPolicy: decision.backendPolicy || backendPolicy.PROTECT,
    ...(decision.backendPolicyWhy ? { backendPolicyWhy: decision.backendPolicyWhy } : {}),
    targets,
    host: { pid: process.pid, role: hostRole(request) },
  };
  deps.audit(entry, { dataDir: request.dataDir });
  if (decision.backendPolicyWhy) {
    deps.warn(
      `[verified-kill] ${decision.backendPolicyWhy}: source=${entry.source} may not stop the backend`,
      {
        source: entry.source,
      },
    );
  }
  const refused = targets.filter((t) => t.result === 'refused' || t.result === 'unresolved');
  if (refused.length) {
    deps.warn(
      `[verified-kill] refused to kill ${refused.length} target(s) (source=${entry.source})`,
      {
        refused,
      },
    );
  }
  return result;
}

const defaultWarn = (msg, detail) => {
  // eslint-disable-next-line no-console
  console.warn(msg, JSON.stringify(detail));
};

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

function decide(request, tbl) {
  if (tbl?.portOwnersKnown === false || (request.requirePortOwners && !knownPortOwners(tbl)))
    return portRefusal(request, tbl);
  return decideKillTargets(
    request,
    tbl && tbl.rows,
    new Set(request.protectedPids || []),
    (tbl && tbl.portOwners) || [],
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
    strictBirth: request.strictBirth === true,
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
