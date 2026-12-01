/**
 * FileSave Verify Review Guard
 *
 * Decides a verify.md save while an earlier one is still under review (task
 * 1687, "審査中") or held for a human at `in_progress`: an explicit failure
 * from the verifier / operator is admitted (task 1663), anything else is
 * answered 202 without being stored. Otherwise it reserves the review for this
 * save. Not responsible for the review itself or for the `verify_done` branch
 * of the late-fail admission (guards.ts keeps that).
 *
 * NOTE: phase-output-validator is deliberately not imported here — guards.ts
 * loads this module and its tests replace that validator.
 */

import { createLogger } from '../../../../config/logger';
import { recordTransition } from '../../../../services/workflow/transition-recorder';
import { reserveVerifyReview } from '../../../../services/workflow/verify-review-pending';
import type { WorkflowStatus } from '../../../../services/workflow/workflow-types';
import { HTTP_STATUS } from '../../../../utils/common/http-status';
import type { LateFailAdmission, LateFailRequest } from './late-fail/admission';

const log = createLogger('routes:workflow:handlers:files');

/** Transition cause of a verify.md re-save ignored while a review hold waits on a person. */
export const VERIFY_RESAVE_DURING_HOLD_CAUSE = 'verify_resave_during_review_hold_ignored';

/** What the guard decided for a verify.md save. */
export type VerifyReviewGuardOutcome =
  | { ok: true; status: WorkflowStatus; lateFail?: LateFailAdmission; releaseReview?: () => void }
  | { ok: false; status: WorkflowStatus; httpStatus: number; body: Record<string, unknown> };

/** Whether a review hold waits on a person at `in_progress` (read failure = not held). */
async function isHeldUnderReview(taskId: number): Promise<boolean> {
  const { probeReviewHold } = await import('../../../../services/workflow/review-hold');
  const probe = await probeReviewHold(taskId);
  // NOTE: An unreadable hold is not treated as held here: the save's own CAS
  // (status-transition-apply.ts) refuses to write over a review hold anyway.
  return probe.state === 'held' && probe.hold.heldAt === 'in_progress';
}

/**
 * Guard a verify.md save against a pending or held review.
 *
 * @param taskId - Task being saved / 対象タスク
 * @param status - Status the guard evaluated / ガードが評価した状態
 * @param lateFailRequest - Body and source, to admit an explicit failure / 遅れた不合格の判定材料
 * @returns ok with the reservation (or the late-fail admission), or a 202 to return as-is / 判定結果
 */
export async function guardVerifyReview(
  taskId: number,
  status: WorkflowStatus,
  lateFailRequest?: LateFailRequest,
): Promise<VerifyReviewGuardOutcome> {
  const held = await isHeldUnderReview(taskId);
  if (!held) {
    // Checked and registered in the same tick (no await in between), so two
    // saves can never both start a review — whatever status they read.
    const releaseReview = reserveVerifyReview(taskId);
    if (releaseReview) return { ok: true, status, releaseReview };
  }

  // Task 1663, widened to the review (d3): the verifier's or the operator's
  // explicit failure must not be locked out by the pending pass.
  if (lateFailRequest) {
    const { judgeLateFailVerify } = await import('./late-fail/admission');
    const lateFail = await judgeLateFailVerify(taskId, lateFailRequest);
    if (lateFail) return { ok: true, status, lateFail: { ...lateFail, atStatus: status } };
  }

  log.info(
    { taskId, held },
    held
      ? '[Workflow] verify.md resave ignored — review held for a human decision'
      : '[Workflow] verify.md resave ignored — the previous save is still under review',
  );
  await recordTransition({
    taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause: held ? VERIFY_RESAVE_DURING_HOLD_CAUSE : 'verify_inflight_retry_ignored',
    phase: 'verify',
    metadata: {
      attemptedFileType: 'verify',
      reason: held
        ? 'review hold awaiting a human decision'
        : 'the previous verify.md is still under review',
    },
  }).catch(() => {});
  return {
    ok: false,
    status,
    httpStatus: HTTP_STATUS.ACCEPTED,
    body: held
      ? {
          success: true,
          reviewHeld: true,
          workflowStatus: status,
          message:
            '差分レビューが人の判断待ちで保留中です。新しい verify.md は保存されていません。' +
            '保留の解消（指摘の受け入れ、または上書き）を待ってください。',
        }
      : {
          success: true,
          alreadyInFlight: true,
          reviewPending: true,
          workflowStatus: status,
          message:
            '直前に保存した verify.md が審査中です（品質ゲート/敵対的レビュー/コミット・PR作成）。' +
            '新しい内容は保存されていません。数分待ってから GET /workflow/tasks/{taskId}/files で最新状態を確認してください。' +
            '同じ内容を再送信する必要はありません。',
        },
  };
}
