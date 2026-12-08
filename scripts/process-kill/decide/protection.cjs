/**
 * process-kill/decide/protection
 *
 * Which processes must not be stopped even when their identity matches.
 * The backend lineage rules live in ../backend-policy.cjs.
 */
'use strict';

const { normExe, bornNotBefore } = require('./identity.cjs');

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

const birthKnown = (row) => /^\d+$/.test(row.birth);

/**
 * PIDs of the ancestors of `pid`, which the caller must never stop.
 *
 * @param {Map<number, object>} byPid - Table rows by pid / PID ごとの行
 * @param {number} pid - Start process / 起点
 * @returns {Set<number>} Ancestor pids / 祖先の PID
 */
function ancestorsOf(byPid, pid) {
  const out = new Set();
  let cur = byPid.get(pid);
  while (cur && cur.ppid > 0 && !out.has(cur.ppid)) {
    const parent = byPid.get(cur.ppid);
    // NOTE: ppid survives the parent's exit, so a "parent" born after its child
    // only reuses the PID (task 1858: our own cmd.exe). Stop only when both
    // births are known; an undated link stays protected.
    if (parent && birthKnown(parent) && birthKnown(cur) && !bornNotBefore(cur, parent)) break;
    out.add(cur.ppid);
    cur = parent;
  }
  return out;
}

/**
 * Why a row must not be stopped, or null when it may be.
 *
 * @param {object} row - Candidate row / 候補の行
 * @param {Map<number, object>} byPid - Table rows by pid / PID ごとの行
 * @param {Set<number>} protectedPids - Protected pids / 保護する PID
 * @param {Set<number>} sparePids - Spared pids / 除外する PID
 * @returns {string | null} Refusal reason / 拒否の理由
 */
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

module.exports = { ALWAYS_PROTECTED_NAMES, ancestorsOf, protectionReason };
