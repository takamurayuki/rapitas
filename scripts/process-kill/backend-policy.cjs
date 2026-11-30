/**
 * backend-policy
 *
 * Which kill paths may stop rapitas's own backend, and how a backend is
 * recognised. Every other path keeps the backend, its ancestors and the 3001
 * listener protected unconditionally. Not responsible for performing kills.
 *
 * Why: dev.js's restart (exit 75, deploys, the restart button), its exit
 * cleanup and the port-freeing before a backend start must be able to stop the
 * old backend, or the new one cannot bind 3001. Agent, verification and
 * phase-end paths must never be able to do so, even by passing a flag.
 */
'use strict';

const path = require('path');

/** Default: the backend lineage and the 3001 listener are never killed. */
const PROTECT = 'protect';
/** Only for BACKEND_STOP_SOURCES: an identity-verified own backend may be killed. */
const ALLOW_OWN_BACKEND = 'allow-verified-own-backend';

/** The only sources that may stop rapitas's own backend (plan: 経路ごとの backend 系統と 3001 の扱い). */
const BACKEND_STOP_SOURCES = Object.freeze([
  'dev-restart-backend',
  'dev-cleanup',
  'dev-port-free',
  'backend-port-free',
]);

/** Executables a rapitas backend runs as. */
const BACKEND_EXES = new Set(['bun', 'rapitas-backend']);
// NOTE: `server-entry` is the dev:stable entry (`bun server-entry.ts`); its
// command line carries no "rapitas-backend", so the marker list includes it.
const BACKEND_CMD_MARKER = /rapitas-backend|server-main|server-entry/i;

function normExe(exe) {
  const base = path.win32.basename(path.posix.basename(String(exe || ''))).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

/**
 * The policy that actually applies to a request. A source outside
 * BACKEND_STOP_SOURCES asking for the allow policy is downgraded to protect.
 *
 * @param {{source?: string, backendPolicy?: string}} request - Kill request / 停止の要求
 * @returns {{policy: string, why?: string}} Effective policy / 適用する方針
 */
function effectiveBackendPolicy(request) {
  if (request.backendPolicy !== ALLOW_OWN_BACKEND) return { policy: PROTECT };
  if (BACKEND_STOP_SOURCES.includes(request.source)) return { policy: ALLOW_OWN_BACKEND };
  return { policy: PROTECT, why: 'backend-policy-not-allowed' };
}

/**
 * Audit fields for the effective policy (used where no decision is made).
 *
 * @param {{source?: string, backendPolicy?: string}} request - Kill request / 停止の要求
 * @returns {{backendPolicy: string, backendPolicyWhy?: string}} Fields / 監査の項目
 */
function effectiveBackendPolicyMeta(request) {
  const { policy, why } = effectiveBackendPolicy(request);
  return { backendPolicy: policy, ...(why ? { backendPolicyWhy: why } : {}) };
}

/**
 * Backend lineage in a table: the backend-port listeners, extra backend pids
 * and all their ancestors.
 *
 * @param {Map<number, {ppid: number}>} byPid - Rows by pid / PID ごとの行
 * @param {Iterable<number>} roots - Port owners and known backend pids / 起点
 * @returns {Set<number>} Lineage / 系統
 */
function backendLineage(byPid, roots) {
  const out = new Set();
  for (const root of roots) {
    let pid = root;
    while (Number.isInteger(pid) && pid > 0 && !out.has(pid)) {
      out.add(pid);
      const row = byPid.get(pid);
      pid = row ? row.ppid : 0;
    }
  }
  return out;
}

/**
 * Why a backend-lineage row is not rapitas's own backend, or null when it is.
 * The caller has already matched the recorded birth (identityMismatch).
 *
 * @param {{exe: string, cmd: string}} row - Current row / 現在の行
 * @returns {string | null} Reason / 理由
 */
function notOwnBackend(row) {
  if (!BACKEND_EXES.has(normExe(row.exe))) return 'exe-mismatch';
  if (row.cmd && !BACKEND_CMD_MARKER.test(row.cmd)) return 'not-own-backend';
  return null;
}

module.exports = {
  PROTECT,
  ALLOW_OWN_BACKEND,
  BACKEND_STOP_SOURCES,
  effectiveBackendPolicy,
  effectiveBackendPolicyMeta,
  backendLineage,
  notOwnBackend,
};
