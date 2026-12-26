/**
 * conflict-task-identity
 *
 * How a PR conflict-resolution task is titled and recognised (#1856). Kept free
 * of dependencies: conflict-task.ts is replaced whole by `mock.module` in many
 * tests. Not responsible for filing the task.
 */

/** Reason code recorded when such a task is left out of the size check. */
export const CONFLICT_TASK_EXEMPT_REASON = 'conflict_resolution_task';

/** Task statuses that mean a conflict task is still doing its job (don't re-file or race it). */
export const CONFLICT_TASK_ACTIVE_STATUSES = ['todo', 'in-progress', 'blocked'];

/**
 * Title of the task that resolves a PR's conflicts.
 *
 * @param prNumber - Conflicting PR / 競合中のPR番号
 * @returns The title / 題名
 */
export function conflictTaskTitle(prNumber: number): string {
  return `PR #${prNumber} の競合を解消`;
}

/**
 * Whether a task is the one filed to resolve its linked PR's conflicts. The
 * whole title must match, so a task that merely looks like one is not.
 *
 * @param task - Title and linked PR number / 題名と紐付いたPR番号
 * @returns True for a conflict-resolution task / 競合解消タスクなら true
 */
export function isConflictResolutionTask(task: {
  title?: string | null;
  githubPrId?: number | null;
}): boolean {
  return task.githubPrId != null && task.title === conflictTaskTitle(task.githubPrId);
}
