/**
 * FileSave Status Transition — verify gate
 *
 * Decides what a saved verify.md may do: requirement replan, validator,
 * self-repair bounce or block. Not responsible for persisting a verify_done
 * advance (status-transition-apply does).
 */
import {
  blockTaskOrRecordReason,
  resolveHoldCause,
} from '../../../../services/workflow/blocked-write-support';
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { markLatestExecutionFailed, wasNonConvergenceCutoffJustRecorded } from './shared';
import { RequirementReplanHeldError } from '../../../../middleware/error-handler';
import { isExpectedReplanHold } from '../../../../services/workflow/requirement-replan-policy';
import type { ZeroDiffReviewReceipt } from '../../../../services/workflow/zero-diff-pr-completion';

const log = createLogger('routes:workflow:handlers:files');

/** A committed requirement replan, or the gate's verdict on the saved report. */
export type VerifySaveGateResult =
  | { replanned: true }
  | {
      replanned: false;
      completionReceipt: ZeroDiffReviewReceipt | undefined;
      newStatus: string | undefined;
      verifyRepairBounced: boolean;
    };

/**
 * Run the replan review and the verify validator for a saved verify.md.
 *
 * @param params - taskId / pre-save status / persisted content / ownership check / 入力一式
 * @returns Replan marker, or the receipt, next status and bounce flag / 再計画か判定結果
 * @throws {RequirementReplanHeldError} When an expected hold blocks the review / 想定内の保留
 */
export async function runVerifySaveGate(params: {
  taskId: number;
  currentStatus: string | null | undefined;
  savedContent: string;
  assertOwnership?: () => void;
  /** Test hook: shortens the fail-round review wait (default 5 min). */
  failRoundReviewTimeoutMs?: number;
}): Promise<VerifySaveGateResult> {
  const { taskId, currentStatus, savedContent, assertOwnership } = params;
  let newStatus: string | undefined;
  // See computeAndApplyStatusTransition: set when the repair already persisted its own bounce.
  let verifyRepairBounced = false;
  const { attemptRequirementReplan } =
    await import('../../../../services/workflow/requirement-replan-service');
  const replan = await attemptRequirementReplan(prisma, taskId);
  if (replan.committed) {
    return { replanned: true };
  }
  if (replan.reason !== 'no_mismatch') {
    // Stale evidence / an in-flight review cannot authorize either repair or
    // completion; the queue policy re-queues and the next save re-reviews.
    // (An undecidable reviewer verdict no longer lands here — the service
    // converts it into an inconclusive no-mismatch receipt, see
    // requirement-replan-service.ts.)
    if (isExpectedReplanHold(replan.reason)) {
      // NOTE (task #961, #1023): budget_exhausted means priorReplans reached its
      // cap (requirement-replan-policy.ts) — an append-only counter that
      // never decreases, so this is an expected terminal state, not a
      // crash. Throwing RequirementReplanHeldError (AppError) instead of a
      // plain Error keeps queue-skip-policy.ts's retry-suppression from
      // being undermined by a false-alarm ERROR log on the very save that
      // reached the cap (see error-handler.ts for the suppression detail).
      // #1023: not_reviewable / stale_* / execution_superseded / review_in_progress are
      // likewise state guards (task not in-progress, evidence moved on), not crashes.
      // Unknown reasons deliberately stay a plain Error so real anomalies still log ERROR.
      throw new RequirementReplanHeldError(replan.reason);
    }
    throw new Error(`Requirement replan review held: ${replan.reason}`);
  }
  let completionReceipt: ZeroDiffReviewReceipt | undefined = replan.completionReceipt;
  // No plan contradiction is not proof that requirements passed. All existing
  // verification, repair and commit/PR/merge gates still run below.
  // Run the verify validator (catches "claims all-pass but body says
  // failed" hallucinations + explicit ❌ markers). When validation
  // signals a real failure we hold the task at `in_progress` and
  // mark task.status='blocked' so the user notices, instead of
  // silently advancing to verify_done and auto-PR.
  try {
    const { validateVerify } = await import('../../../../services/workflow/phase-output-validator');
    const { loadPlanContentForVerify } =
      await import('../../../../services/workflow/plan-for-verify');
    const { loadMeasuredVerification } =
      await import('../../../../services/workflow/verify-claim-loader');
    const measured = await loadMeasuredVerification(taskId, savedContent);
    const plan = await loadPlanContentForVerify(taskId);
    const initialValidation = validateVerify(savedContent, plan, measured);
    const { allowZeroDiffTestsNotRun } =
      await import('../../../../services/workflow/zero-diff-pr-verify-claim');
    const baseValidation = await allowZeroDiffTestsNotRun(
      taskId,
      savedContent,
      plan,
      measured,
      initialValidation,
    );
    // A stop during the measured read must neither bounce nor advance.
    assertOwnership?.();
    // Task 1626: observe-only shadow run, then (flag-on only) stricter-only merge of criteria rejections.
    const { observeDraftShadow, applyDraftRejections } =
      await import('../../../../services/workflow/verify-draft/verify-draft-gate');
    const recorded = await observeDraftShadow({
      taskId,
      content: savedContent,
      measured,
      validation: baseValidation,
    });
    // 観測の待機中に停止された保存は、修復にも完了にも進めない。
    assertOwnership?.();
    const verifyValidation = await applyDraftRejections(baseValidation, savedContent, measured, {
      recorded,
    });
    let rejected = !verifyValidation.ok && verifyValidation.severity >= 80;
    if (!verifyValidation.ok && !rejected) {
      const { inspectZeroDiffTarget } =
        await import('../../../../services/workflow/zero-diff-pr-completion');
      rejected = (await inspectZeroDiffTarget(taskId)).kind !== 'not_applicable';
    }
    if (rejected && verifyValidation.infrastructureHold) {
      // Task 1890: nothing for the implementer to fix — hold without a repair bounce.
      const { holdForVerifyInfrastructure } =
        await import('../../../../services/workflow/verify-infrastructure-hold-write');
      assertOwnership?.();
      const outcome = await holdForVerifyInfrastructure({
        taskId,
        expectedWorkflowStatus: currentStatus ?? null,
        summary: verifyValidation.summary,
        checks: verifyValidation.infrastructureHold.checks,
        actor: 'verifier',
        source: 'status-transition-verify-gate',
      });
      if (outcome === 'held') await markLatestExecutionFailed(taskId, verifyValidation.summary);
    } else if (rejected) {
      // A historical pass or PR does not establish that this HEAD passed.
      // Current validation failures must repair or hold; never infer completion
      // from stale evidence (task 906).
      // Self-repair loop: bounce the workflow back to the implementer with
      // the failure as feedback so the runner re-runs implement → verify,
      // instead of dead-ending at `blocked`. Only block once the bounded
      // repair attempts are exhausted.
      const { attemptVerifyRepairOrWithdraw } =
        await import('../../../../services/workflow/no-change-shortcut/repair-or-withdraw');
      // NOTE: Task 1955 — review the diff now so its blocker/major findings ride on this bounce
      // instead of costing a second round. Skipped where the bounce would not happen.
      const { wouldCutOffThisRound, reviewFailRound } = await import('./verify-fail-round-review');
      const reviewSection = (await wouldCutOffThisRound(
        taskId,
        verifyValidation.summary,
        savedContent,
      ))
        ? ''
        : await reviewFailRound(taskId, params.failRoundReviewTimeoutMs);
      assertOwnership?.();
      const repair = await attemptVerifyRepairOrWithdraw(
        taskId,
        currentStatus ?? null,
        `${verifyValidation.summary}${reviewSection}`,
        savedContent,
      );

      if (repair.bounced && repair.newStatus) {
        log.warn(
          { taskId, attempt: repair.attempt, newStatus: repair.newStatus },
          '[Workflow] verify.md failed validation — re-running implement→verify (self-repair)',
        );
        // Bounce: the runner re-runs the implementer from this status.
        // attemptVerifyRepairOrWithdraw() already persisted task.status/workflowStatus
        // and recorded its own `verify_repair` transition — newStatus is set
        // only so the HTTP response reports the real status; the generic
        // save-transition block below must NOT repeat that work.
        newStatus = repair.newStatus;
        verifyRepairBounced = true;
      } else if (repair.stale) {
        // The workflow advanced past the evaluated status while this
        // verdict was in flight (e.g. a re-verify already passed) —
        // blocking now would clobber a live/terminal state (task 551).
        log.warn(
          { taskId, summary: verifyValidation.summary },
          '[Workflow] stale verify failure — workflow moved on; neither bouncing nor blocking',
        );
        verifyRepairBounced = true; // skip the generic save-transition below too
      } else {
        log.warn(
          { taskId, summary: verifyValidation.summary },
          '[Workflow] verify.md failed validation and repairs exhausted — blocking task',
        );
        // A cutoff already recorded its own row for this rejection (task 674/705/715): the
        // hold completes it instead of adding `verify_validation_failed`. `cutoffRecorded` is
        // the in-band signal (task 710); the DB read is the backstop.
        const cutoff = repair.cutoffRecorded || (await wasNonConvergenceCutoffJustRecorded(taskId));
        await blockTaskOrRecordReason(
          prisma,
          {
            taskId,
            ...(await resolveHoldCause(taskId, cutoff, 'verify_validation_failed')),
            reason: verifyValidation.summary || 'verify.md が検証を通過しませんでした',
            actor: 'verifier',
            phase: 'verify',
            source: 'status-transition-verify-gate',
            rowStatus: {
              fromStatus: currentStatus ?? null,
              toStatus: currentStatus ?? 'in_progress',
            },
            metadata: { sizeBytes: savedContent.length },
            invariantViolation: true,
            invariantMessage: verifyValidation.summary,
          },
          log,
        );
        // Align the execution/session to failed so the log viewer doesn't show
        // 「完了」 while the task is blocked (the status gap).
        await markLatestExecutionFailed(
          taskId,
          `検証に失敗したためブロックしました: ${verifyValidation.summary}`,
        );
        // newStatus stays undefined — caller skips the verify_done
        // transition + auto-commit/PR pipeline below.
      }
    } else {
      if (completionReceipt && verifyValidation.ok && baseValidation.zeroDiffClaim) {
        completionReceipt = { ...completionReceipt, zeroDiffClaim: baseValidation.zeroDiffClaim };
      }
      log.info(`[Workflow] Verification saved: setting newStatus to verify_done`);
      newStatus = 'verify_done';
    }
  } catch (err) {
    // The artifact is already saved. An unavailable validator/repair is not
    // evidence of success and must never authorize downstream commit/PR gates.
    log.error({ err, taskId }, '[Workflow] verify gate failed; refusing status advancement');
    throw err;
  }

  return {
    replanned: false,
    completionReceipt,
    newStatus,
    verifyRepairBounced,
  };
}
