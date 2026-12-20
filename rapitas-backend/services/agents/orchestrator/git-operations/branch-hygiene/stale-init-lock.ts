/**
 * StaleInitLock
 *
 * Reads `git worktree list --porcelain` and recognizes the lock an interrupted
 * `git worktree add` leaves behind. It does not decide idleness or preservation,
 * and removes nothing — worktree-sweep.ts does that.
 */

/** One entry of `git worktree list --porcelain`. */
export interface WorktreeEntry {
  path: string;
  head: string;
  branch?: string;
  locked: boolean;
  lockReason?: string;
}

/**
 * Parse the porcelain worktree list.
 *
 * @param porcelain - Output of `git worktree list --porcelain` / 一覧の出力
 * @returns Entries in git's order, paths `/`-separated / git の出力順の一覧
 */
export function parseWorktrees(porcelain: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const line of porcelain.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (cur) out.push(cur);
      cur = { path: line.slice(9).replace(/\\/g, '/'), head: '', locked: false };
    } else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (cur && line.startsWith('branch '))
      cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (cur && line === 'locked') cur.locked = true;
    else if (cur && line.startsWith('locked ')) {
      cur.locked = true;
      cur.lockReason = line.slice(7);
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Whether the entry holds the lock `git worktree add --detach` takes while it works.
 *
 * @param entry - Worktree entry / 作業場所の情報
 * @returns True only for the exact reason on a detached HEAD / 理由が完全一致し切り離しの場合のみ true
 */
export function isInterruptedInitLock(entry: WorktreeEntry): boolean {
  return entry.lockReason === 'initializing' && !entry.branch;
}

/**
 * Whether `git status --porcelain` shows work that removal would lose.
 *
 * @param porcelain - Status output, untrimmed / 加工していない status の出力
 * @param interrupted - The worktree was never checked out to the end / 作成途中で止まった作業場所か
 * @returns True when any line counts as work / 作業とみなす行があれば true
 */
export function hasUncommittedWork(porcelain: string, interrupted: boolean): boolean {
  // NOTE: An interrupted add has no index, so every file shows as `D  `, and the ones
  // already written as `??`; the caller checks their content (interrupted-content.ts). Both
  // blanks are matched so a trimmed ` D x` (read as `D x`) still counts.
  return porcelain
    .split(/\r?\n/)
    .some(
      (line) => line !== '' && !(interrupted && (line.startsWith('D  ') || line.startsWith('?? '))),
    );
}
