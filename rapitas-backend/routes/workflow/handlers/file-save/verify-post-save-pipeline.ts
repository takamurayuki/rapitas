import {
  settleZeroDiffConflict,
  type ZeroDiffReviewReceipt,
} from '../../../../services/workflow/zero-diff-pr-completion';
/**
 * FileSave Verify Post-Save Pipeline
 *
 * Runs everything that follows a passing verify.md's save — the empty-diff
 * completion gate, the adversarial jury review, the verifier re-judgement, the
 * `in_progress → verify_done` advance and the commit / PR / merge completion —
 * as ONE unit of work registered with the verify-completion in-flight registry
 * before any of it is awaited.
 * Not responsible for the stage logic itself; only for the ordering, the
 * advance and the registration boundary.
 */

import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import type { WorkflowFileType } from '../../core/workflow-helpers';
import { registerVerifyCompletion } from '../../../../services/workflow/verify-completion-inflight';
import { trackPublication } from '../../../../services/workflow/publish/publication-activity';
import { recordTransition } from '../../../../services/workflow/transition-recorder';
import { VERIFY_REVIEW_STATUS } from '../../../../services/workflow/verify-review-pending';
import { runVerifyCompletionGate } from './verify-completion-gate';
import { runAdversarialDiffReview } from './verify-adversarial-review';
import { runVerifyCommitPrCompletion, type CommitPrCompletionOutcome } from './verify-commit-pr';
import { holdIfVerifierIneligible } from '../../../../services/workflow/verifier-eligibility';
import { readResolutionBaseline } from '../../../../services/workflow/publish/override/resolution-baseline';
import {
  recordStagesSettled,
  traceVerifyStage,
} from '../../../../services/workflow/verify-stage/stage-recorder';
import { withStageOwner } from '../../../../services/workflow/verify-stage/stage-owner';
import { httpDiffReviewEnd } from '../../../../services/workflow/verify-stage/stage-ends';
import { markVerifyReviewDecided } from '../../../../services/workflow/verify-review-stage';

const log = createLogger('routes:workflow:handlers:files');

/** How the review of a saved verify.md ended, as reported to the saver. */
export type VerifyReviewOutcome =
  | 'passed'
  | 'failed'
  | 'held'
  | 'deferred'
  | 'blocked'
  | 'advance_failed';

/** The completion outcome plus how the review ended (absent when nothing was reviewed). */
export type VerifyPostSaveOutcome = CommitPrCompletionOutcome & {
  reviewOutcome?: VerifyReviewOutcome;
};

/** Transition cause recorded when a passed review could not move the task to verify_done. */
export const VERIFY_REVIEW_ADVANCE_FAILED_CAUSE = 'verify_review_advance_failed';

/** Transition cause recorded when the post-save automation threw. */
export const VERIFY_REVIEW_ABORTED_CAUSE = 'verify_review_aborted';

/**
 * Runs the post-save automation for a passing verify.md.
 *
 * NOTE: Task 1687 — the task sits at `in_progress` ("審査中") while this runs
 * and reaches `verify_done` only once the jury passed and the verifier was
 * judged eligible. A failing review bounces from `in_progress`, so no failed
 * review is ever recorded as a pass. The in-memory `newStatus === 'verify_done'`
 * still marks "a passing verify.md under review" for the stages below.
 *
 * Registering the whole sequence BEFORE the first await (task 658/660) leaves
 * no moment between the save and the final outcome in which the automation is
 * running but unregistered.
 *
 * @param params - taskId / fileType / newStatus after the status transition / saved verify.md content / 入力一式
 * @returns The completion outcome (pass-through when the save was not a passing verify) / 完了処理の結果
 */
export async function runVerifyPostSaveAutomation(params: {
  completionReceipt?: ZeroDiffReviewReceipt;
  taskId: number;
  fileType: WorkflowFileType;
  newStatus: string | undefined;
  savedContent: string;
}): Promise<VerifyPostSaveOutcome> {
  const { taskId, fileType, newStatus } = params;

  if (fileType !== 'verify' || newStatus !== 'verify_done') {
    return { newStatus, taskMarkedDone: false, autoCommitPRResult: {} };
  }

  const work = trackPublication(taskId, async (): Promise<VerifyPostSaveOutcome> => {
    const review = () => reviewThenComplete({ ...params, newStatus });
    const executionId = params.completionReceipt?.executionId;
    try {
      // The stages below belong to the run whose verify.md this is.
      return await (executionId ? withStageOwner(taskId, () => executionId, review) : review());
    } catch (err) {
      await recordTransition({
        taskId,
        fromStatus: VERIFY_REVIEW_STATUS,
        toStatus: VERIFY_REVIEW_STATUS,
        actor: 'system',
        cause: VERIFY_REVIEW_ABORTED_CAUSE,
        phase: 'verify',
        metadata: { error: err instanceof Error ? err.message : String(err) },
      }).catch(() => {});
      throw err;
    }
  });

  // Register synchronously, before the first await: the runner may poll this
  // task at any moment after the save, and must see it as live work.
  registerVerifyCompletion(taskId, work);
  return work;
}

async function reviewThenComplete(params: {
  completionReceipt?: ZeroDiffReviewReceipt;
  taskId: number;
  fileType: WorkflowFileType;
  newStatus: string;
  savedContent: string;
}): Promise<VerifyPostSaveOutcome> {
  const { taskId, fileType, newStatus, savedContent } = params;
  // Taken before the gate and the diff review: a resolution that lands while
  // they run outranks both eligibility inquiries of this save (task 1845).
  const baseline = await readResolutionBaseline(taskId);
  const completionGate = await runVerifyCompletionGate({
    baseline,
    completionReceipt: params.completionReceipt,
    taskId,
    fileType,
    newStatus,
    savedContent,
  });
  const { conflictTask, isConflictResolutionTask, preferredBaseBranchForVerify, zeroDiffTarget } =
    completionGate;

  const reviewDiff = () =>
    runAdversarialDiffReview({
      taskId,
      executionId: params.completionReceipt?.executionId,
      fileType,
      newStatus,
      verifyGateBlocked: completionGate.verifyGateBlocked,
      isConflictResolutionTask,
      savedContent,
      preferredBaseBranchForVerify,
    });
  const adversarial = zeroDiffTarget
    ? { newStatus, verifyGateBlocked: completionGate.verifyGateBlocked, staleVerifyRequest: false }
    : completionGate.verifyGateBlocked
      ? // The completion gate already stopped: the jury does not run, so no stage.
        await reviewDiff()
      : await traceVerifyStage(taskId, 'diff_review', reviewDiff, (review) =>
          httpDiffReviewEnd(review, newStatus, isConflictResolutionTask),
        );
  // No jury for a conflict fix: what follows is the final checks, not a review.
  if (isConflictResolutionTask) markVerifyReviewDecided(taskId);

  // NOTE: The verifier is judged again only now, once the jury did not stop
  // (task 1589): a below-tier relief needs the jury's pass on this diff, and
  // the tier ledger records a pass — eligible or relieved — only after it.
  // A deferred (model not reported) or stale save is not re-judged here.
  let reliefBlocked = false;
  const juryLetThrough =
    !adversarial.verifyGateBlocked &&
    !adversarial.staleVerifyRequest &&
    completionGate.completionDeferred !== true;
  if (juryLetThrough && !completionGate.verifyGateBlocked) {
    const relief = await holdIfVerifierIneligible({
      taskId,
      fromStatus: VERIFY_REVIEW_STATUS,
      source: 'http_save',
      phase: 'in_run',
      reliefMode: 'evaluate',
      baseline,
    });
    reliefBlocked = relief.outcome !== 'ok';
  }

  // A hold, a deferral, a stale verdict or a bounce is not a pass (d2): only
  // a let-through with an eligible verifier advances to verify_done.
  const verifyGateBlocked =
    adversarial.verifyGateBlocked || completionGate.completionDeferred === true || reliefBlocked;
  let receipt = params.completionReceipt;
  let reviewOutcome: VerifyReviewOutcome;
  let statusForCompletion: string | undefined;
  // A review that moved the task (a bounce) is never a pass, even unflagged.
  const passed =
    !verifyGateBlocked && !adversarial.staleVerifyRequest && adversarial.newStatus === newStatus;
  if (zeroDiffTarget) {
    const base = { taskMarkedDone: false, autoCommitPRResult: {}, newStatus: VERIFY_REVIEW_STATUS };
    if (!passed) {
      const stopped = await classifyStop(taskId, {
        bounced: false,
        deferred: completionGate.completionDeferred,
      });
      return { ...base, reviewOutcome: stopped };
    }
    if (!receipt || receipt.taskId !== taskId)
      throw new Error('Missing server completion review receipt');
    const settled = await settleZeroDiffConflict({
      receipt,
      target: zeroDiffTarget,
      workflowStatus: VERIFY_REVIEW_STATUS,
      claim: receipt.zeroDiffClaim,
    });
    if (settled === 'completed') await recordZeroDiffCompletion(taskId);
    return settled === 'completed'
      ? { ...base, newStatus: 'completed', taskMarkedDone: true, reviewOutcome: 'passed' }
      : { ...base, reviewOutcome: 'blocked' };
  }
  if (passed) {
    try {
      if (!receipt) throw new Error('Missing server completion review receipt');
      const { advanceReviewedVerify } =
        await import('../../../../services/workflow/requirement-replan-commit');
      receipt = await advanceReviewedVerify(prisma, receipt);
      reviewOutcome = 'passed';
      statusForCompletion = 'verify_done';
    } catch (err) {
      // Fail closed, no retry: a receipt only comes from an LLM review, so a
      // retry would mean reviewing again. The task stays at in_progress.
      const reason = err instanceof Error ? err.message : String(err);
      log.warn({ taskId, reason }, '[Workflow] Passed review could not advance to verify_done');
      await recordTransition({
        taskId,
        fromStatus: VERIFY_REVIEW_STATUS,
        toStatus: VERIFY_REVIEW_STATUS,
        actor: 'system',
        cause: VERIFY_REVIEW_ADVANCE_FAILED_CAUSE,
        phase: 'verify',
        metadata: { reason },
      }).catch(() => {});
      reviewOutcome = 'advance_failed';
      statusForCompletion = VERIFY_REVIEW_STATUS;
    }
  } else {
    const bouncedTo =
      adversarial.newStatus && adversarial.newStatus !== 'verify_done'
        ? adversarial.newStatus
        : undefined;
    statusForCompletion = bouncedTo ?? VERIFY_REVIEW_STATUS;
    reviewOutcome = await classifyStop(taskId, {
      bounced: !!bouncedTo && !adversarial.staleVerifyRequest,
      deferred: completionGate.completionDeferred === true,
    });
  }

  const outcome = await runVerifyCommitPrCompletion({
    completionReceipt: receipt,
    taskId,
    fileType,
    newStatus: statusForCompletion,
    // NOTE: A deferred eligibility decision (verifier model not reported yet)
    // lets the jury run above but never commit/PR/complete here — the run's
    // epilogue or the manual post-run settle decides once the model is known.
    verifyGateBlocked: verifyGateBlocked || reviewOutcome === 'advance_failed',
    staleVerifyRequest: adversarial.staleVerifyRequest,
    isConflictResolutionTask,
    conflictTask,
    savedContent,
    preferredBaseBranchForVerify,
  });
  return { ...outcome, reviewOutcome };
}

/** A zero-diff conflict completes without publishing: leave the evidence publishing would. */
async function recordZeroDiffCompletion(taskId: number): Promise<void> {
  await traceVerifyStage(
    taskId,
    'pr_creation',
    async () => null,
    () => ({ result: 'skipped', reason: '差分がないため公開はありません' }),
  );
  recordStagesSettled(taskId, 'passed');
}

/** Name a stop for the save response, from the stages' flags and the task row. */
async function classifyStop(
  taskId: number,
  flags: { bounced: boolean; deferred: boolean },
): Promise<VerifyReviewOutcome> {
  if (flags.bounced) return 'failed';
  const live = await prisma.task
    .findUnique({ where: { id: taskId }, select: { status: true, haltReason: true } })
    .catch(() => null);
  const { REVIEW_HOLD_HALT_REASON } =
    await import('../../../../services/workflow/review-hold-state');
  if (live?.haltReason === REVIEW_HOLD_HALT_REASON) return 'held';
  if (live?.status === 'blocked') return 'blocked';
  return flags.deferred ? 'deferred' : 'failed';
}
