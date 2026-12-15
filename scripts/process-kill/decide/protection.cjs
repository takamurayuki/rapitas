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

/** One step of the ancestor walk, kept so a refusal can say how it got there. */
function linkOf(cur, ppid, parent, spawned) {
  const fromBirthKnown = birthKnown(cur);
  const toBirthKnown = parent !== undefined && birthKnown(parent);
  const inOrder = fromBirthKnown && toBirthKnown ? bornNotBefore(cur, parent) : null;
  return { from: cur.pid, to: ppid, fromBirthKnown, toBirthKnown, inOrder, spawned };
}

/**
 * Remove, from the top of the walk down, the ancestors proven to descend from our
 * child: born after their own parent and not before the caller.
 */
function dropDescendants(links, byPid, start) {
  for (const pid of [...links.keys()].reverse()) {
    const row = byPid.get(pid);
    if (!bornNotBefore(row, byPid.get(row.ppid)) || !bornNotBefore(row, start)) return;
    links.delete(pid);
  }
}

/**
 * Ancestors of `pid` with the link that led to each, in walk order.
 *
 * @param {Map<number, object>} byPid - Table rows by pid / PID ごとの行
 * @param {number} pid - Start process / 起点
 * @param {(pid: number) => boolean} [spawnedByStart] - Whether the start process
 *        itself spawned that pid; none by default / 起点自身が起動した PID か
 * @returns {Map<number, object>} Link by ancestor pid / 祖先の PID ごとのつながり
 */
function ancestorLinksOf(byPid, pid, spawnedByStart = () => false) {
  const links = new Map();
  const start = byPid.get(pid);
  let cur = start;
  while (cur && cur.ppid > 0 && !links.has(cur.ppid)) {
    const parent = byPid.get(cur.ppid);
    const spawned = spawnedByStart(cur.ppid);
    // NOTE: ppid survives the parent's exit, so our own child can reuse a dead
    // ancestor's PID (task 1858). Birth order alone must not end the walk: a
    // clock step or DST makes a real parent look younger. A live ancestor has
    // held its PID since before we started, so it can never be one we spawned:
    // an unreadable birth therefore ends the walk too (task 1887).
    if (spawned && parent !== undefined) {
      if (!bornNotBefore(cur, parent)) break;
      // A correctly ordered link from a row other than ours means our child's
      // own child took the dead PID: everything proven below it is ours.
      if (cur !== start && bornNotBefore(cur, start)) {
        dropDescendants(links, byPid, start);
        break;
      }
    }
    links.set(cur.ppid, linkOf(cur, cur.ppid, parent, spawned));
    cur = parent;
  }
  return links;
}

/**
 * PIDs of the ancestors of `pid`, which the caller must never stop.
 *
 * @param {Map<number, object>} byPid - Table rows by pid / PID ごとの行
 * @param {number} pid - Start process / 起点
 * @param {(pid: number) => boolean} [spawnedByStart] - Whether the start process
 *        itself spawned that pid; none by default / 起点自身が起動した PID か
 * @returns {Set<number>} Ancestor pids / 祖先の PID
 */
function ancestorsOf(byPid, pid, spawnedByStart) {
  return new Set(ancestorLinksOf(byPid, pid, spawnedByStart).keys());
}

/**
 * Where the `protected-pid` protection of a pid came from.
 *
 * @param {number} pid - Refused pid / 断った PID
 * @param {Set<number>} extraPids - Explicit protections / 追加の保護 PID
 * @param {number} selfPid - Caller pid / 呼び出し元
 * @param {Map<number, object>} links - Result of {@link ancestorLinksOf} / 祖先のつながり
 * @returns {{source: 'extra' | 'self' | 'ancestor', path?: Array<object>}} Origin;
 *          `path` leads from the caller to `pid` / 出どころ
 */
function protectionOrigin(pid, extraPids, selfPid, links) {
  if (extraPids.has(pid)) return { source: 'extra' };
  if (pid === selfPid) return { source: 'self' };
  const walked = [...links.values()];
  return { source: 'ancestor', path: walked.slice(0, walked.findIndex((l) => l.to === pid) + 1) };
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

module.exports = {
  ALWAYS_PROTECTED_NAMES,
  ancestorLinksOf,
  ancestorsOf,
  protectionOrigin,
  protectionReason,
};
