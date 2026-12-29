/**
 * log-health-worktree-origin
 *
 * Tells whether a logged error was thrown by code running from a task worktree.
 * Such code is an unmerged branch under verification, not what ships, so its
 * errors are the task's own business and must not be filed as production bugs.
 */

/** A stack frame located under `<repo>/.worktrees/` (either path separator). */
const WORKTREE_FRAME = /^\s*at .*[\\/]\.worktrees[\\/]/m;

/**
 * Whether the stack's frames point into a task worktree.
 *
 * Only the stack is read: the primary backend names worktree paths in its own
 * messages (git failures, cleanup), and those are its own code failing.
 *
 * @param stack - Logged stack trace, if any / ログのスタックトレース
 * @returns True when a frame runs from `.worktrees/` / worktree 内のコードなら true
 */
export function isFromTaskWorktree(stack: string | undefined): boolean {
  return stack !== undefined && WORKTREE_FRAME.test(stack);
}
