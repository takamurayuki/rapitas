/**
 * Late-fail verify transition
 *
 * Bounces an admitted failing verify.md into the repair loop, or leaves the
 * task held and tells a person. Not responsible for admission (./admission.ts);
 * the requirement-replan review is deliberately skipped — it would replan or
 * hold instead of repairing.
 */

import { prisma } from '../../../../../config';
import { createLogger } from '../../../../../config/logger';
import {
  blockTaskOrRecordReason,
  resolveHoldCause,
} from '../../../../../services/workflow/blocked-write-support';
import { buildNotificationI18n } from '../../../../../services/communication/notification-i18n';
import { markLatestExecutionFailed } from '../shared';
import { requeueLateFailRepair } from './requeue';
import { LATE_FAIL_VERIFY_CAUSE } from '../../../../../services/workflow/late-fail-verify/state';

const log = createLogger('routes:workflow:handlers:files');

const FALLBACK_SUMMARY = '合格の保存後に、不合格の verify.md が提出されました。';

/**
 * The summary of the rejection, for the repair feedback: the validator's, or the
 * stated verdict when no claim can be read. Carries the validator's hold mark.
 */
async function rejectionSummary(
  taskId: number,
  content: string,
): Promise<{ summary: string; infrastructureHold?: { checks: string[] } }> {
  try {
    // NOTE: such a report was admitted on its wording; the validator would only say
    // "claim missing", and the repair classifier would then drop a real failure.
    const { parseVerifyClaim } = await import('../../../../../services/workflow/verify-claim');
    const { stripRepairFeedback } =
      await import('../../../../../services/workflow/verify-scan-text');
    // Same text as admission.ts judged: a quoted claim is the previous round's.
    const own = stripRepairFeedback(content);
    if (parseVerifyClaim(own).kind !== 'ok') {
      const { NONPASSING_VERDICT_SUMMARY, quoteNonpassingRows } =
        await import('../../../../../services/workflow/phase-output-validator-sections');
      return { summary: NONPASSING_VERDICT_SUMMARY + quoteNonpassingRows(content) };
    }
    const { validateVerify } =
      await import('../../../../../services/workflow/phase-output-validator');
    const { loadPlanContentForVerify } =
      await import('../../../../../services/workflow/plan-for-verify');
    const { loadMeasuredVerification } =
      await import('../../../../../services/workflow/verify-claim-loader');
    const verdict = validateVerify(
      own,
      await loadPlanContentForVerify(taskId),
      await loadMeasuredVerification(taskId, own),
    );
    return verdict.ok ? { summary: FALLBACK_SUMMARY } : verdict;
  } catch (err) {
    log.warn({ err, taskId }, '[Workflow] Late-fail summary unavailable');
    return { summary: FALLBACK_SUMMARY };
  }
}

/** Tell a person the failure was recorded but not repaired. Never throws. */
async function notifyHeld(taskId: number, why: string): Promise<void> {
  try {
    const task = await prisma.task.findUnique({ where: { id: taskId }, select: { title: true } });
    const title = task?.title ?? `#${taskId}`;
    const detail = ` 合格の後に不合格の検証が届きましたが差し戻せませんでした（${why}）。マージと完了は停止しています。`;
    await prisma.notification.create({
      data: {
        type: 'blocked_escalation',
        title: 'ブロックされたタスクが対応待ちです',
        message: `#${taskId}「${title}」の対応が必要です。${detail}`,
        link: `/tasks?taskId=${taskId}`,
        metadata: JSON.stringify({
          taskId,
          source: 'late_fail_verify',
          i18n: buildNotificationI18n('blocked_escalation', {
            taskId,
            taskTitle: title,
            reason: 'late_fail_verify',
            detail,
          }),
        }),
      },
    });
  } catch (err) {
    log.warn({ err, taskId }, '[Workflow] Late-fail hold notification failed');
  }
}

/**
 * Repair an admitted late failure.
 *
 * @param taskId - Task at verify_done, or still under review / 対象タスク
 * @param savedContent - The persisted failing report / 保存した不合格の本文
 * @returns The status bounced to, or none when the task stays held / 差し戻し先。保留なら無し
 * @throws When the repair itself fails; the recorded admission keeps the merge stopped / 差し戻しの失敗
 */
export async function runLateFailTransition(
  taskId: number,
  savedContent: string,
): Promise<{ newStatus?: string }> {
  try {
    // attemptVerifyRepair does not look at review holds; bouncing would skip the
    // person's pending decision.
    const { probeReviewHold } = await import('../../../../../services/workflow/review-hold');
    if ((await probeReviewHold(taskId)).state !== 'clear') {
      await notifyHeld(taskId, 'レビュー保留中');
      return {};
    }
    const { summary, infrastructureHold } = await rejectionSummary(taskId, savedContent);
    // NOTE: The admission may come while the passing save is still under review
    // at in_progress (task 1687), so the bounce starts from the status the
    // admission was recorded at — never the live one: a second, concurrent
    // admission must lose the repair CAS once the first one bounced.
    const admitted = await prisma.workflowTransition.findFirst({
      where: { taskId, cause: LATE_FAIL_VERIFY_CAUSE },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { toStatus: true },
    });
    const fromStatus = admitted?.toStatus ?? 'verify_done';
    if (infrastructureHold) {
      // Task 1890: held, not bounced; the admission row keeps the merge stopped.
      const { holdForVerifyInfrastructure } =
        await import('../../../../../services/workflow/verify-infrastructure-hold-write');
      await holdForVerifyInfrastructure({
        taskId,
        expectedWorkflowStatus: fromStatus,
        summary,
        checks: infrastructureHold.checks,
        actor: 'system',
        source: 'late-fail-transition',
      });
      await notifyHeld(taskId, '検証の基盤の問題でテストの成功件数を読めない');
      return {};
    }
    const { attemptVerifyRepairOrWithdraw } =
      await import('../../../../../services/workflow/no-change-shortcut/repair-or-withdraw');
    const repair = await attemptVerifyRepairOrWithdraw(taskId, fromStatus, summary, savedContent);
    if (repair.bounced && repair.newStatus) {
      await requeueLateFailRepair(taskId, repair.newStatus);
      return { newStatus: repair.newStatus };
    }
    if (!repair.stale) {
      // The hold completes the row already on record (the cutoff, else the admission), so
      // `hasFreshVerifyRejection` keeps reading a rejection as the latest one.
      const { cause } = await resolveHoldCause(
        taskId,
        repair.cutoffRecorded,
        LATE_FAIL_VERIFY_CAUSE,
      );
      await blockTaskOrRecordReason(
        prisma,
        {
          taskId,
          cause,
          alreadyRecordedCause: cause,
          reason: `検証に失敗したためブロックしました: ${summary}`,
          actor: 'system',
          phase: 'verify',
          source: 'late-fail-transition',
        },
        log,
      );
      await markLatestExecutionFailed(taskId, `検証に失敗したためブロックしました: ${summary}`);
    }
    await notifyHeld(
      taskId,
      repair.stale ? 'タスクまたはテーマが停止中' : '差し戻しの上限または打ち切り',
    );
    return {};
  } catch (err) {
    await notifyHeld(taskId, '差し戻し処理の失敗');
    throw err;
  }
}
