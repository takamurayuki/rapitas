/**
 * verify-review-stage
 *
 * Tells the UI which part of the post-verify work a task is in: the independent
 * diff review, or the checks and publication that follow a passed review.
 * Display only — the dispatchers keep reading verify-review-pending.ts, whose
 * `pending` covers both parts.
 *
 * NOTE: In-process memory like verify-review-pending.ts. A restart forgets the
 * decision together with the pending state it qualifies.
 */

/** `pending` = diff review running, `checking` = review passed, final checks running. */
export type VerifyReviewDisplay = 'pending' | 'checking' | 'held';

const decided = new Set<number>();

/**
 * Remember that the diff review of the task's current verify.md passed.
 *
 * @param taskId - Task id / タスクID
 */
export function markVerifyReviewDecided(taskId: number): void {
  decided.add(taskId);
}

/**
 * Forget the decision: a new verify.md was saved, or the review stopped the task.
 *
 * @param taskId - Task id / タスクID
 */
export function clearVerifyReviewDecided(taskId: number): void {
  decided.delete(taskId);
}

/**
 * Turn the dispatch gate into what the UI shows.
 *
 * @param taskId - Task id / タスクID
 * @param gate - Gate from readVerifyReviewGate / 審査の判定
 * @returns `checking` when the review already passed, else the gate / 表示用の状態
 */
export function toVerifyReviewDisplay(
  taskId: number,
  gate: 'pending' | 'held' | null,
): VerifyReviewDisplay | null {
  if (gate === 'pending' && decided.has(taskId)) return 'checking';
  return gate;
}

/** Clear every remembered decision (tests only). */
export function resetVerifyReviewStage(): void {
  decided.clear();
}
