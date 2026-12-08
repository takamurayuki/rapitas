/**
 * FileSave Verify Adversarial Review
 *
 * Independent adversarial diff review of a passing verify.md, including
 * history-contamination recovery (worktree rebuild) and the stale-verdict
 * compare-and-swap guards.
 * Not responsible for the empty-diff gate or commit/PR completion.
 */

import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import type { WorkflowFileType } from '../../core/workflow-helpers';
import {
  withTaskJuryGate,
  JuryGateBusyError,
  recordJuryGateCompletion,
} from '../../../../services/workflow/verify-jury-completion';
import {
  withJuryRun,
  confirmJuryRunStillBound,
} from '../../../../services/workflow/jury-review-run';
import { completionSeats } from '../../../../services/workflow/jury-completion-seats';
import { applyFailVerdict } from './verify-adversarial-review-fail';
import { VERIFY_REVIEW_STATUS } from '../../../../services/workflow/verify-review-pending';
import { diffReviewGap } from '../../../../services/workflow/verify-stage/stage-ends';
import type { StageEnd } from '../../../../services/workflow/verify-stage/stage-types';

const log = createLogger('routes:workflow:handlers:files');

/**
 * Result of the adversarial-review stage. `staleVerifyRequest` is set when a
 * slow, synchronous check finished only after this task already moved past the
 * in_progress review status it was evaluated against — e.g. a second, faster
 * verify/repair round already completed and merged it. It makes downstream
 * stages skip any further mutation this request would otherwise make (rollback
 * AND completion), since acting on a stale read here would just corrupt an
 * already-resolved task.
 */
export interface AdversarialReviewOutcome {
  newStatus?: string;
  verifyGateBlocked: boolean;
  staleVerifyRequest: boolean;
  /** Set when the save went on without a verdict on the diff. */
  reviewGap?: StageEnd;
}

export type ReviewParams = {
  taskId: number;
  executionId?: number | null;
  fileType: WorkflowFileType;
  newStatus: string | undefined;
  verifyGateBlocked: boolean;
  isConflictResolutionTask: boolean;
  savedContent: string;
  preferredBaseBranchForVerify: string | null;
  /** Wait limit for the other gate (tests shorten it). */
  gateMaxWaitMs?: number;
};

/** The jury verdict that decided the outcome, for the completion record. */
export type DecidingReview = {
  verdict: string;
  unknownReason?: string;
  unavailableRisk?: unknown;
  diffFingerprint?: string | null;
  /** Seats of that review, copied into the completion record (task 1589). */
  seats?: unknown;
} | null;

/**
 * Runs the adversarial diff review for a passing verify.md save.
 *
 * Independent adversarial diff review: a cross-provider JURY (majority
 * vote, tie→fail) scores the ACTUAL diff against plan + acceptance
 * criteria, catching wrong/incomplete implementations that the
 * self-reported verify.md misses. On a FAIL verdict, bounce the workflow
 * back to the implementer (self-repair loop). Availability is risk-gated
 * inside the diff-review gate: low-risk 'unknown' fails open; high-risk changes
 * fail closed when no juror is reachable.
 *
 * @param params - taskId / fileType / newStatus / gate flags / content / base branch / 入力一式
 * @returns Possibly rolled-back newStatus + updated gate/stale flags
 */
export async function runAdversarialDiffReview(
  params: ReviewParams,
): Promise<AdversarialReviewOutcome> {
  const eligible =
    params.fileType === 'verify' &&
    params.newStatus === 'verify_done' &&
    !params.verifyGateBlocked &&
    !params.isConflictResolutionTask;
  if (!eligible) {
    return {
      newStatus: params.newStatus,
      verifyGateBlocked: params.verifyGateBlocked,
      staleVerifyRequest: false,
    };
  }
  // Serialised with the CLI epilogue's fallback gate, and closed with a
  // completion record bound to verify.md's sha256 + the reviewed diff, written
  // only after this gate has acted (verify-jury-completion.ts).
  const busy = (): AdversarialReviewOutcome => ({
    newStatus: params.newStatus,
    verifyGateBlocked: params.verifyGateBlocked,
    staleVerifyRequest: true,
  });
  // NOTE: Inside the in-process queue, the DB lock (JuryReviewRun +
  // Task.juryRunId, companion design 4.5.1) is taken first; verify.md's sha256
  // and the criteria revision are read only after it, and re-checked before
  // the verdict is applied. Another process's run holding it = busy.
  const gated = withTaskJuryGate(
    params.taskId,
    () =>
      withJuryRun(
        { taskId: params.taskId, source: 'http_save' },
        async (run) => {
          const { outcome, deciding } = await reviewAndApply(params, (r) =>
            confirmJuryRunStillBound(run, r),
          );
          const judged = outcome.verifyGateBlocked ? 'stopped' : 'passed';
          if (
            !outcome.staleVerifyRequest &&
            deciding?.diffFingerprint &&
            run.verifySha256 &&
            run.criteriaRevision
          ) {
            // Applied verdict only: the follow_up deferral, keyed by this run (task 1547).
            const fu = await import('../../../../services/workflow/jury-follow-up-record');
            const key = { taskId: params.taskId, juryRunId: run.id, review: deciding };
            // The task is under review at in_progress (task 1687) unless a bounce moved it.
            const moved = outcome.newStatus && outcome.newStatus !== 'verify_done';
            const status = moved ? outcome.newStatus! : VERIFY_REVIEW_STATUS;
            const at = { status, source: 'http_save' as const };
            const followUp = await fu.recordFollowUpDeferral({ ...key, ...at, outcome: judged });
            await recordJuryGateCompletion({
              ...(followUp ? { followUp } : {}),
              taskId: params.taskId,
              verifySha256: run.verifySha256,
              diffFingerprint: deciding.diffFingerprint,
              criteriaRevision: run.criteriaRevision,
              juryRunId: run.id,
              verdict: deciding.verdict,
              outcome: judged,
              source: 'http_save',
              // The seats of the review that DECIDED (the re-review after a
              // worktree rebuild), read by the below-tier relief (task 1589).
              seats: completionSeats(deciding.seats),
            });
          }
          const seen = deciding
            ? { diffFingerprint: deciding.diffFingerprint, verdict: deciding.verdict }
            : {};
          // `deciding` is also null for a discarded verdict, which is stale, not a gap.
          const wentOn = !outcome.staleVerifyRequest && !outcome.verifyGateBlocked;
          const gap = wentOn ? diffReviewGap(deciding) : null;
          return {
            result: gap ? { ...outcome, reviewGap: gap } : outcome,
            seen: { ...seen, outcome: outcome.staleVerifyRequest ? null : judged },
          };
        },
        busy,
      ),
    params.gateMaxWaitMs,
  );
  return gated.catch((err: unknown) => {
    if (!(err instanceof JuryGateBusyError)) throw err;
    // The other gate is still deciding and owns the outcome. Stale = the
    // downstream stages skip both rollback and commit/PR for this request.
    log.warn(
      { taskId: params.taskId },
      '[Workflow] Jury gate busy past wait limit — save not acted on',
    );
    return busy();
  });
}

/** Pre-apply check (jury-review-run.ts): false = the verdict was discarded. */
type ApplyGuard = (review: DecidingReview) => Promise<boolean>;

async function reviewAndApply(
  params: ReviewParams,
  canApply: ApplyGuard,
): Promise<{ outcome: AdversarialReviewOutcome; deciding: DecidingReview }> {
  const { taskId } = params;
  let newStatus = params.newStatus;
  let verifyGateBlocked = params.verifyGateBlocked;
  let staleVerifyRequest = false;
  let deciding: DecidingReview = null;

  const reviewSession = await prisma.agentSession
    .findFirst({
      where: { config: { taskId }, worktreePath: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { worktreePath: true },
    })
    .catch(() => null);
  const { reviewDiffAdversarially } =
    await import('../../../../services/agents/verification/adversarial-diff-review');
  const review = await reviewDiffAdversarially({
    taskId,
    worktreePath: reviewSession?.worktreePath,
  }).catch(() => null);
  deciding = review;
  // Design 4.5.1: before ANY of the verdict is applied (hold, bounce, block,
  // worktree rebuild, commit/PR, completion record) the run must still own the
  // lock and the criteria / verify.md must be what it started on.
  const discarded = (): { outcome: AdversarialReviewOutcome; deciding: DecidingReview } => ({
    outcome: { newStatus, verifyGateBlocked, staleVerifyRequest: true },
    deciding: null,
  });
  if (!(await canApply(review))) return discarded();

  if (review?.verdict === 'hold') {
    // The review could not be settled (high-risk change with no jury, or a
    // serious dispute the verifier could not decide): neither bounce work
    // nobody has shown to be wrong, nor commit it — park it for a human.
    const { holdFromReview } = await import('../../../../services/workflow/review-hold');
    // Held where it is under review (task 1687 d2): an unsettled review is not a pass.
    const held = await holdFromReview({
      taskId,
      review,
      source: 'http_save',
      fromStatus: VERIFY_REVIEW_STATUS,
    });
    if (held === 'held') {
      verifyGateBlocked = true;
    } else {
      // The task moved on (or carries another halt) while the review ran:
      // this request must not act at all, exactly like a stale FAIL.
      staleVerifyRequest = true;
      const live = await prisma.task
        .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
        .catch(() => null);
      if (live?.workflowStatus) newStatus = live.workflowStatus;
    }
    return { outcome: { newStatus, verifyGateBlocked, staleVerifyRequest }, deciding };
  }

  if (review?.baseSatisfied?.length && review.verdict !== 'fail') {
    log.info(
      { taskId, paths: review.baseSatisfied.map((s) => s.path) },
      '[Workflow] Adversarial review passed — flagged plan items already exist on the base ref',
    );
  }

  if (review && review.verdict === 'fail') {
    // Extracted to verify-adversarial-review-fail.ts (file-size split); unchanged.
    return applyFailVerdict({
      params,
      review,
      reviewSession,
      canApply,
      state: { newStatus, verifyGateBlocked, staleVerifyRequest },
    });
  }

  return { outcome: { newStatus, verifyGateBlocked, staleVerifyRequest }, deciding };
}
