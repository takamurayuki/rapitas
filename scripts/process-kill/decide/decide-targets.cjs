/**
 * process-kill/decide/decide-targets
 *
 * Turns a kill request and a process table into the kill list and outcomes.
 * It reads no table and stops no process.
 */
'use strict';

const backendPolicy = require('../backend-policy.cjs');
const { normExe, identityMismatch, bornNotBefore } = require('./identity.cjs');
const { ancestorLinksOf, protectionOrigin, protectionReason } = require('./protection.cjs');

/**
 * One audit outcome for a target.
 *
 * @param {string} spec - Target kind / 対象の種類
 * @param {number} pid - Process id / PID
 * @param {object | null} row - Table row / 行
 * @param {string} result - Result / 結果
 * @param {string} [why] - Reason / 理由
 * @param {object} [protection] - Origin of a `protected-pid` refusal / 保護の出どころ
 * @returns {object} Outcome / 結果の1件
 */
function outcomeOf(spec, pid, row, result, why, protection) {
  return {
    spec,
    pid,
    name: row ? row.exe : '',
    birth: row ? row.birth : '',
    result,
    ...(why ? { why } : {}),
    ...(protection ? { protection } : {}),
  };
}

/**
 * Whether births must match exactly (requested, or any target came from a PID file).
 *
 * @param {object} request - Kill request / 停止の要求
 * @returns {boolean} True for exact matching / 完全一致なら true
 */
function usesStrictBirth(request) {
  return (
    request.strictBirth ?? request.targets?.some((target) => target.spec === 'pid-file') ?? false
  );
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
 * @param {(pid: number) => boolean} [spawnedByCaller] - Whether `selfPid` itself
 *        spawned that pid; without it every ancestor link is protected / 呼び出し元が起動した PID か
 * @returns {{kill: Array<object>, outcomes: Array<object>, backendPolicy: string, backendPolicyWhy?: string}} Decision / 判定
 */
function decideKillTargets(
  request,
  rows,
  protectedPids = new Set(),
  portOwners = [],
  spawnedByCaller = undefined,
) {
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
  const links = ancestorLinksOf(byPid, selfPid, spawnedByCaller);
  const prot = new Set([...protectedPids, selfPid, ...links.keys()]);
  const originOf = (pid, why) =>
    why === 'protected-pid' ? protectionOrigin(pid, protectedPids, selfPid, links) : undefined;
  const spare = new Set(request.sparePids || []);
  const kill = [];
  const outcomes = [];
  const expected = new Map();
  const strictBirth = usesStrictBirth(request);
  for (const t of targets) {
    const spec = t.spec || 'target';
    if (expected.has(t.pid)) continue;
    const row = byPid.get(t.pid);
    if (!row) {
      outcomes.push(outcomeOf(spec, t.pid, null, 'gone'));
      continue;
    }
    const mismatch = identityMismatch(t, row, strictBirth);
    const mayBeOwned = !mismatch || mismatch === 'missing-exe';
    // 身元の不一致を理由に子ハンドルへ切り替える場合も、backend の保護を優先する。
    const protectedWhy =
      (mayBeOwned ? protectionReason(row, byPid, prot, spare) : null) ||
      (mayBeOwned || policy === backendPolicy.PROTECT ? backendReason(row) : null);
    if (protectedWhy || mismatch) {
      outcomes.push(
        outcomeOf(
          spec,
          t.pid,
          row,
          protectedWhy ? 'refused' : unverified,
          protectedWhy || mismatch,
          originOf(t.pid, protectedWhy),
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
          const origin = originOf(child.pid, why);
          outcomes.push(outcomeOf('descendant', child.pid, child, 'refused', why, origin));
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

module.exports = { outcomeOf, usesStrictBirth, decideKillTargets };
