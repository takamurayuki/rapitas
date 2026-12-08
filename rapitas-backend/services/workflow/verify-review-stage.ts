/**
 * verify-review-stage
 *
 * Tells the UI which part of the post-verify work a task is in: the independent
 * diff review, or the stage of the checks and publication that follow it.
 * Display only — the dispatchers keep reading verify-review-pending.ts, whose
 * `pending` covers both parts.
 *
 * NOTE: In-process memory like verify-review-pending.ts. A restart forgets the
 * decision together with the pending state it qualifies.
 */

import { hasTrackedPublication } from './publish/publication-activity';
import { currentVerifyStage } from './verify-stage/stage-recorder';
import { STAGE_DISPLAY, type VerifyStageDisplay } from './verify-stage/stage-types';

/** `pending` = diff review, `checking` / `syncing` / `publishing` = what follows it. */
export type VerifyReviewDisplay = VerifyStageDisplay | 'held';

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
 * @returns The running stage's value, else `checking` between stages / 表示用の状態
 */
export function toVerifyReviewDisplay(
  taskId: number,
  gate: 'pending' | 'held' | null,
): VerifyReviewDisplay | null {
  if (gate === 'held') return gate;
  const stage = currentVerifyStage(taskId);
  if (stage) return STAGE_DISPLAY[stage];
  // A running publication is past the review, whether or not a jury ran for it
  // (retries, zero-diff saves) and also past verify_done, where the gate is gone.
  if (hasTrackedPublication(taskId)) return 'checking';
  if (gate === 'pending') return decided.has(taskId) ? 'checking' : 'pending';
  return null;
}

/** Clear every remembered decision (tests only). */
export function resetVerifyReviewStage(): void {
  decided.clear();
}
