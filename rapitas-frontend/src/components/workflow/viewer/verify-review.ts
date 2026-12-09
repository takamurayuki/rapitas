/**
 * verify-review
 *
 * How the UI reads the backend's `verifyReview` (a saved verify.md under the
 * independent diff review, or held for a person). Display only: the backend
 * (verify-review-pending.ts) decides the value.
 */
import type { VerifyStage } from '@/types/verify-stage.types';

/**
 * `pending` = diff review running, `checking` = the final checks are running,
 * `syncing` = develop is being merged in and re-checked, `publishing` = push and
 * PR creation, `held` = waiting for a person's decision.
 */
export type VerifyReviewState = 'pending' | 'checking' | 'syncing' | 'publishing' | 'held';

/** The post-verify stage a task stopped in. */
export interface VerifyStopState {
  stage: VerifyStage;
  result: 'failed' | 'stopped' | 'held' | 'interrupted';
  reason: string | null;
}

/**
 * The review state that still applies to a status. Status and review can come
 * from different requests, so a value left over after a send-back is dropped.
 *
 * @param status - Workflow status being drawn / 表示中のワークフロー状態
 * @param review - Review state from the backend / backendが返した審査状態
 * @returns The state, or null when it does not apply / 適用外ならnull
 */
export function effectiveVerifyReview(
  status: string | null | undefined,
  review: VerifyReviewState | null | undefined,
): VerifyReviewState | null {
  if (status !== 'in_progress' && status !== 'verify_done') return null;
  return review ?? null;
}

/**
 * Whether the review state is a stage AFTER the diff review passed. Verification
 * itself is over by then: the stages that follow deliver the verified work.
 *
 * @param review - Review state / 審査状態
 * @returns true for the final checks, the develop sync and the push / PR / 差分レビュー後の段ならtrue
 */
export function isPastDiffReview(review: VerifyReviewState | null | undefined): boolean {
  return review === 'checking' || review === 'syncing' || review === 'publishing';
}

// Every automatic stage shares the running hue.
const RUNNING_TONE = {
  badge: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
  pill: 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 border-blue-300 dark:border-blue-600',
};

/** Blue = running, amber = waiting on a person (ui-design-language status hues). */
export const VERIFY_REVIEW_TONE: Record<VerifyReviewState, { badge: string; pill: string }> = {
  pending: RUNNING_TONE,
  checking: RUNNING_TONE,
  syncing: RUNNING_TONE,
  publishing: RUNNING_TONE,
  held: {
    badge: 'bg-amber-100 text-amber-700 dark:bg-amber-800/50 dark:text-amber-300',
    pill: 'bg-amber-50 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400 border-amber-300 dark:border-amber-600',
  },
};
