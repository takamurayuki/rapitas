/**
 * process-kill/decide/report
 *
 * Merges execution results into the decision, then audits and warns.
 * It makes no kill decision.
 */
'use strict';

const path = require('path');
const backendPolicy = require('../backend-policy.cjs');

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

/**
 * Build the caller result, append the audit entry and warn about refusals.
 *
 * @param {object} request - Kill request / 停止の要求
 * @param {object} decision - Decision / 判定
 * @param {Array<object>} executed - Executor results / 実行結果
 * @param {object} deps - audit, warn, now / 注入
 * @param {string} [command] - Executed command / 実行したコマンド
 * @returns {{killed: number[], targets: Array<object>}} Outcome / 結果
 */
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

/**
 * Default warning sink.
 *
 * @param {string} msg - Message / 本文
 * @param {object} detail - Detail / 詳細
 */
const defaultWarn = (msg, detail) => {
  // eslint-disable-next-line no-console
  console.warn(msg, JSON.stringify(detail));
};

module.exports = { finish, defaultWarn };
