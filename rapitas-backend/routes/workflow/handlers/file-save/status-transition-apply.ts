/**
 * FileSave Status Transition — apply
 *
 * Persists a computed status transition, checks the workflow invariants and
 * records the transition. Not responsible for deciding the next status.
 */
import {
  blockTaskOrRecordReason,
  INVARIANT_CUTOFF_CAUSE,
} from '../../../../services/workflow/blocked-write-support';
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import type { WorkflowFileType } from '../../core/workflow-helpers';
import { recordTransition } from '../../../../services/workflow/transition-recorder';
import { checkWorkflowInvariants } from '../../../../services/workflow/workflow-invariants';
import { attemptInvariantCutoff } from '../../../../services/workflow/verify-invariant-repair';
import { markLatestExecutionFailed } from './shared';
import type { CompletionReviewReceipt } from '../../../../services/workflow/requirement-replan-commit';
import type { parseQuestionOptionsBlock } from '../../../../services/workflow/question-options-parser';
import { resolveExplicitOrDefaultKind } from '../../../../services/workflow/question-kind-resolver';
import { OPERATOR_WAIT_METADATA_KEY } from '../../../../services/workflow/question-operator-action';
import { VERIFY_REVIEW_STATUS } from '../../../../services/workflow/verify-review-pending';
import { REVIEW_HOLD_HALT_REASON } from '../../../../services/workflow/review-hold-state';
import { RequirementReplanHeldError } from '../../../../middleware/error-handler';

const log = createLogger('routes:workflow:handlers:files');

/**
 * Persist the new status and record it.
 *
 * @param params - Save inputs, the computed status and the question context / 保存入力と算出結果
 * @returns `aborted` when the question CAS lost, else the updated receipt / CAS不一致なら中断
 * @throws {Error} When a passing verify has no review receipt / 受領書が無い場合
 */
export async function applyStatusTransition(params: {
  taskId: number;
  fileType: WorkflowFileType;
  currentStatus: string | null | undefined;
  savedContent: string;
  newStatus: string;
  questionSnapshot: {
    status: string;
    workflowStatus: string | null;
    updatedAt: Date;
  } | null;
  questionBlock: ReturnType<typeof parseQuestionOptionsBlock>;
  questionWaitsOnOperator: boolean;
  completionReceipt: CompletionReviewReceipt | undefined;
}): Promise<
  { aborted: true } | { aborted: false; completionReceipt: CompletionReviewReceipt | undefined }
> {
  const {
    taskId,
    fileType,
    currentStatus,
    savedContent,
    newStatus,
    questionSnapshot,
    questionBlock,
    questionWaitsOnOperator,
  } = params;
  let { completionReceipt } = params;
  if (fileType === 'question' && questionSnapshot) {
    const changed = await prisma.task.updateMany({
      where: {
        id: taskId,
        status: questionSnapshot.status,
        workflowStatus: questionSnapshot.workflowStatus,
        updatedAt: questionSnapshot.updatedAt,
      },
      data: { workflowStatus: newStatus, updatedAt: new Date() },
    });
    if (changed.count !== 1) {
      log.info({ taskId }, '[Workflow] Question transition skipped: task changed during save');
      return { aborted: true };
    }
  } else if (fileType === 'verify' && newStatus === 'verify_done') {
    // NOTE: A passing verify.md no longer writes verify_done here (task 1687):
    // the task waits at in_progress ("審査中") until the independent diff
    // review passed, and verify-post-save-pipeline.ts advances it then.
    if (!completionReceipt) throw new Error('Missing server completion review receipt');
    completionReceipt = await enterVerifyReview(taskId, currentStatus, completionReceipt);
  } else
    await prisma.task.update({
      where: { id: taskId },
      // NOTE: No save path marks the task done here any more — research-no-change
      // completion (2e4894a43) and the verify re-run already-done shortcut
      // (e9d608c1c) were removed so completion always passes the gates.
      data: { workflowStatus: newStatus, updatedAt: new Date() },
    });
  // Record the transition + immediately verify invariants. We log
  // violations but DO NOT throw — the file was already saved on disk
  // and rolling back would create a worse "ghost" state.
  const violations = await checkWorkflowInvariants(taskId);
  // Invariant non-convergence (task 755): a violation code that keeps
  // recurring across newStatus-confirm cycles used to be logged forever
  // with no corrective action (task #572: the same missing_file:...plan.md
  // violation recorded twice, 2h43m apart). Checked BEFORE the transition
  // below so the recurrence window does not see this save's own row yet.
  // No windowStart boundary (unlike verify-self-repair's repair-budget
  // reset) — this HTTP-handler path has no "manual retry" reset concept,
  // so the full task history is compared.
  let invariantCutoffRecorded = false;
  if (violations.length > 0) {
    invariantCutoffRecorded = await attemptInvariantCutoff(
      taskId,
      currentStatus ?? null,
      violations.map((v) => `${v.code}:${v.message}`).join(' | '),
      null,
    ).catch((err) => {
      log.warn({ err, taskId }, '[Workflow] attemptInvariantCutoff threw — failing open');
      return false;
    });
    if (invariantCutoffRecorded) {
      const reason = `不変条件違反が複数サイクルで再発したためブロックしました: ${violations.map((v) => v.code).join(', ')}`;
      const cause = INVARIANT_CUTOFF_CAUSE;
      await blockTaskOrRecordReason(
        prisma,
        {
          taskId,
          cause,
          alreadyRecordedCause: cause,
          reason,
          actor: 'system',
          phase: 'verify',
          source: 'status-transition-apply',
        },
        log,
      );
      await markLatestExecutionFailed(taskId, reason);
    }
  }
  // awaiting_question への遷移時のみ、復帰先 status を metadata に保存する
  const transitionMetadata: Record<string, unknown> = {
    sizeBytes: savedContent.length,
  };
  if (newStatus === 'awaiting_question' && currentStatus) {
    transitionMetadata.previousStatus = currentStatus;
    // file_saved:question is the only cause reaching this branch (intake
    // questions raise via intake-gate.ts directly, never through here) —
    // an explicit kind may be embedded in the saved question.md's
    // json:options block; absent one, resolveExplicitOrDefaultKind derives
    // the default from currentStatus (see question-kind-resolver.ts).
    transitionMetadata.kind = resolveExplicitOrDefaultKind({
      cause: `file_saved:${fileType}`,
      explicitKind: questionBlock?.kind,
      currentStatus,
    });
    // Which budget axis this round belongs to, recorded so the guard can
    // separate "the agent asked again" from "a human has not acted yet" on
    // every FUTURE round. Rows written before this key existed carry none
    // and count as agent rounds (question-operator-action.ts).
    transitionMetadata[OPERATOR_WAIT_METADATA_KEY] = questionWaitsOnOperator;
  }
  // Skip the generic transition when the cutoff above already recorded its
  // OWN terminal transition for this save — recording both would duplicate
  // the same event (the same double-record shape verify-self-repair.ts
  // already guards against via repair.cutoffRecorded).
  if (!invariantCutoffRecorded) {
    const enteredReview = fileType === 'verify' && newStatus === 'verify_done';
    if (enteredReview) transitionMetadata.reviewPending = true;
    await recordTransition({
      taskId,
      fromStatus: currentStatus ?? null,
      toStatus: enteredReview ? VERIFY_REVIEW_STATUS : newStatus,
      actor: 'system',
      cause: `file_saved:${fileType}`,
      phase: fileType,
      metadata: transitionMetadata,
      invariantViolation: violations.length > 0,
      invariantMessage:
        violations.length > 0
          ? violations.map((v) => `${v.code}:${v.message}`).join(' | ')
          : undefined,
    });
  }
  if (violations.length > 0) {
    const missingFiles = violations
      .filter((v) => v.code === 'missing_file')
      .map((v) => {
        const m = v.message.match(/but (\S+\.md) is missing/);
        return m ? m[1] : 'unknown';
      });
    log.warn(
      {
        taskId,
        violations,
        missingFiles,
        hint:
          missingFiles.length > 0
            ? `save the missing file(s) via PUT /workflow/tasks/${taskId}/files/<type>, or reset status to draft`
            : 'check task.status consistency or open subtasks',
      },
      '[Workflow] Invariant violations detected after status update',
    );
    // Task 766: attempt code-specific self-repair AFTER the transition above
    // is fully recorded (never before — that would risk the double-record
    // shape task 674/705/710 already hit) and only when the non-convergence
    // cutoff did NOT already escalate this save to blocked.
    const missingFileViolation = violations.find((v) => v.code === 'missing_file');
    if (missingFileViolation && !invariantCutoffRecorded) {
      const { repairMissingFile } = await import('../../../../services/workflow/invariant-repair');
      const repair = await repairMissingFile(taskId, missingFileViolation).catch((err) => {
        log.warn({ err, taskId }, '[Workflow] repairMissingFile threw — failing open');
        return { repaired: false as const };
      });
      if (repair.repaired) {
        log.info(
          { taskId, newStatus: repair.newStatus },
          '[Workflow] missing_file violation self-repaired (workflowStatus rolled back)',
        );
      }
    }
  }

  return { aborted: false, completionReceipt };
}

/**
 * Enter the review of a passing verify.md: CAS the task from its pre-save
 * status to `in_progress` and pin the receipt to the version written, so the
 * post-review advance (and commit/PR) requires the task to be untouched since.
 *
 * @param taskId - Task being saved / 対象タスク
 * @param currentStatus - Workflow status before the save / 保存前の状態
 * @param receipt - The server-held review receipt / サーバー側の受領書
 * @returns The receipt pinned to the new task version / 新しい版に合わせた受領書
 * @throws {RequirementReplanHeldError} When the task changed or is held since the review / 変化・保留時
 */
async function enterVerifyReview(
  taskId: number,
  currentStatus: string | null | undefined,
  receipt: CompletionReviewReceipt,
): Promise<CompletionReviewReceipt> {
  // The lifecycle, stop and snapshot checks the save-time advance applied
  // before task 1687 — a stopped or superseded task is refused here, not
  // after minutes of jury review.
  const { assertReviewedTaskCurrent } =
    await import('../../../../services/workflow/requirement-replan-commit');
  await assertReviewedTaskCurrent(prisma, receipt);
  const updatedAt = new Date(Math.max(Date.now(), receipt.evaluatedUpdatedAt.getTime() + 1));
  const changed = await prisma.task.updateMany({
    where: {
      id: taskId,
      workflowStatus: currentStatus ?? null,
      updatedAt: receipt.evaluatedUpdatedAt,
      // NOTE: `NOT` alone drops NULL rows in SQL, hence the explicit OR.
      OR: [{ haltReason: null }, { haltReason: { not: REVIEW_HOLD_HALT_REASON } }],
    },
    data: { workflowStatus: VERIFY_REVIEW_STATUS, updatedAt },
  });
  if (changed.count !== 1) throw new RequirementReplanHeldError('stale_task');
  return { ...structuredClone(receipt), evaluatedUpdatedAt: updatedAt };
}
