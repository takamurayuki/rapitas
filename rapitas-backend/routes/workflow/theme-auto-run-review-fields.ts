/**
 * theme-auto-run review fields
 *
 * The post-verify fields of one task in the auto-run state: what it is doing, or
 * the stage it stopped in. Not responsible for the rest of the state.
 */
import { readVerifyReviewGate } from '../../services/workflow/verify-review-pending';
import { readPostVerify, toVerifyReviewDisplay } from '../../services/workflow/verify-review-stage';
import { readVerifyStop } from '../../services/workflow/verify-stage/stage-query';
import type { VerifyReviewDisplay } from '../../services/workflow/verify-review-stage';
import type { PostVerify } from '../../services/workflow/verify-stage/post-verify-state';
import type { VerifyStop } from '../../services/workflow/verify-stage/stage-types';

/**
 * Task 1688: fields are added only when there is something to show. A failed
 * read leaves them out rather than failing the whole auto-run state.
 *
 * @param taskId - Task id / タスクID
 * @returns `verifyReview` while working, `verifyStop` after a stop, and the coarse `postVerify` state / 表示項目
 */
export async function reviewFields(taskId: number): Promise<{
  verifyReview?: VerifyReviewDisplay;
  verifyStop?: VerifyStop;
  postVerify?: PostVerify;
}> {
  const gate = await readVerifyReviewGate(taskId).catch(() => null);
  const verifyReview = toVerifyReviewDisplay(taskId, gate);
  // Task 1875: added next to the old fields; the UI moves over in a follow-up.
  const postVerify = await readPostVerify(taskId, gate);
  const extra = postVerify ? { postVerify } : {};
  if (verifyReview) return { verifyReview, ...extra };
  const verifyStop = await readVerifyStop(taskId);
  return verifyStop ? { verifyStop, ...extra } : extra;
}
