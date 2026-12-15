/**
 * auto-merge-recovery-memo
 *
 * Short memory of "GitHub said this PR is not merged yet" for the merged-task recovery,
 * so a held task does not cost one gh call per 60s tick. Never remembers a merged result.
 */

/** How long a not-merged answer is reused. */
export const RECOVERY_MISS_TTL_MS = 3 * 60_000;

const misses = new Map<string, number>();

const key = (taskId: number, prNumber: number, repository: string) =>
  `${repository}:${taskId}:${prNumber}`;

/** Whether the PR was answered "not merged" less than the TTL ago. */
export function recoveryMissIsFresh(
  taskId: number,
  prNumber: number,
  repository: string,
  now = Date.now(),
): boolean {
  const at = misses.get(key(taskId, prNumber, repository));
  return at !== undefined && now >= at && now - at < RECOVERY_MISS_TTL_MS;
}

/** Remember a not-merged answer. */
export function rememberRecoveryMiss(
  taskId: number,
  prNumber: number,
  repository: string,
  now = Date.now(),
): void {
  misses.set(key(taskId, prNumber, repository), now);
}

/** Forget one PR, e.g. when the watcher sees it merged. */
export function forgetRecoveryMiss(taskId: number, prNumber: number, repository: string): void {
  misses.delete(key(taskId, prNumber, repository));
}

/** Test helper. */
export function resetRecoveryMemo(): void {
  misses.clear();
}
