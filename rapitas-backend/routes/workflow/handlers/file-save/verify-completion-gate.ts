import {
  inspectZeroDiffTarget,
  zeroDiffPrNumber,
  type ZeroDiffReviewReceipt,
  type ZeroDiffTarget,
} from '../../../../services/workflow/zero-diff-pr-completion';
/**
 * FileSave Verify Completion Gate
 *
 * Conflict-resolution task detection, the empty-diff completion gate for a
 * passing verify.md (block on first empty diff, complete as 修正不要 on repeat)
 * and the verifier-eligibility hold / deferral (verifier-eligibility.ts).
 * Not responsible for the adversarial diff review or commit/PR completion.
 */

import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import type { WorkflowFileType } from '../../core/workflow-helpers';
import { evaluateCompletionGate } from '../../../../services/workflow/completion-gate';
import { blockReviewedEmptyDiff } from '../../../../services/workflow/reviewed-empty-diff';
import { holdIfVerifierIneligible } from '../../../../services/workflow/verifier-eligibility';
import type { ResolutionBaseline } from '../../../../services/workflow/publish/override/resolution-baseline';
import { resolvePreferredBaseBranch } from '../../../../services/task/task-resolver';
import { VERIFY_REVIEW_STATUS } from '../../../../services/workflow/verify-review-pending';
import { resolveReportVerdict } from '../../../../services/workflow/report-deliverable/report-declaration';

const log = createLogger('routes:workflow:handlers:files');

/**
 * Result of the verify completion-gate stage, shared by the adversarial-review
 * and commit/PR stages downstream.
 */
export interface VerifyCompletionGateOutcome {
  verifyGateBlocked: boolean;
  /**
   * The verifier has not reported its actual model yet: the jury may still run,
   * but commit/PR/completion must wait for the post-run re-judgement.
   */
  completionDeferred: boolean;
  /**
   * The verifier's only defect is a tier below the executor's (task 1589): the
   * jury must run first, then the pipeline judges relief again before commit/PR.
   */
  reliefPending: boolean;
  conflictTask: { title: string | null; githubPrId: number | null } | null;
  isConflictResolutionTask: boolean;
  preferredBaseBranchForVerify: string | null;
  zeroDiffTarget?: ZeroDiffTarget;
}

/**
 * Evaluates the empty-diff completion gate for a passing verify.md save.
 *
 * Completion gate: a passing verify may only complete the task when it is
 * backed by REAL code changes (or verify.md explicitly justifies a no-op).
 * Otherwise it's the silent-skip pattern (agent claimed work it never did —
 * empty diff, no commit) and we block for inspection instead of completing.
 *
 * Conflict-resolution tasks (system-generated "PR #N の競合を解消", githubPrId
 * set at CREATION) deliver their result by PUSHING to the EXISTING PR branch —
 * not as a worktree diff or a new PR. The empty-diff gate, the adversarial
 * diff-review, the scope check and the PR-required gate all assume "diff
 * matches plan → publish a new PR", so they FALSELY bounce these tasks (the
 * `git merge base` pulls the base branch's files into the worktree → scope NG
 * (31 files) and a diff-vs-plan mismatch → verify_repair, looping forever even
 * though the PR is already mergeable). Skip all those gates and complete on a
 * passing verify; the target PR (task.githubPrId) already exists.
 *
 * @param params - taskId / fileType / current newStatus / persisted content / 入力一式
 * @returns Gate outcome + conflict-task classification + resolved base branch
 */
export async function runVerifyCompletionGate(params: {
  completionReceipt?: ZeroDiffReviewReceipt;
  taskId: number;
  fileType: WorkflowFileType;
  newStatus: string | undefined;
  savedContent: string;
  /** Newest hold resolution when the save's review started. */
  baseline?: ResolutionBaseline;
}): Promise<VerifyCompletionGateOutcome> {
  const { taskId, fileType, newStatus, savedContent } = params;

  let verifyGateBlocked = false;
  let completionDeferred = false;
  let reliefPending = false;

  const conflictTask =
    fileType === 'verify' && newStatus === 'verify_done'
      ? await prisma.task.findUnique({
          where: { id: taskId },
          select: { title: true, githubPrId: true },
        })
      : null;
  const isConflictResolutionTask =
    !!conflictTask &&
    conflictTask.githubPrId != null &&
    /^PR #\d+ の競合を解消/.test(conflictTask.title ?? '');
  const claim = params.completionReceipt?.zeroDiffClaim;
  const target =
    claim || (await zeroDiffPrNumber(conflictTask?.title)) !== null
      ? await inspectZeroDiffTarget(taskId)
      : undefined;
  const zeroDiffTarget = claim || target?.kind !== 'not_applicable' ? target : undefined;

  // Resolved once, shared by the completion gate and BOTH history-contamination
  // recovery call sites downstream (adversarial review / verification gate) — see
  // plan.md 申し送り: avoid recomputing resolvePreferredBaseBranch per branch.
  let preferredBaseBranchForVerify: string | null = null;
  if (
    fileType === 'verify' &&
    newStatus === 'verify_done' &&
    !isConflictResolutionTask &&
    !zeroDiffTarget
  ) {
    const gateSession = await prisma.agentSession
      .findFirst({
        where: { config: { taskId }, worktreePath: { not: null } },
        orderBy: { createdAt: 'desc' },
        select: { worktreePath: true },
      })
      .catch(() => null);
    // The worktree's ACTUAL fork point, not a guess — see automated-verifier
    // .ts's diffBaseRef doc comment (task 506). NOTE: theme.defaultBranch,
    // not AgentExecutionConfig.targetBranch alone (task 511: that table is
    // empty for the autonomous pipeline) — see resolvePreferredBaseBranch's
    // doc comment. This call site was missed when the other five were fixed.
    preferredBaseBranchForVerify = await resolvePreferredBaseBranch(taskId);
    // Task 1866: a declared report owes no code change, and must not carry one.
    // `unknown` and `not_declared` are judged as before.
    const report = await resolveReportVerdict(
      taskId,
      gateSession?.worktreePath ?? null,
      preferredBaseBranchForVerify,
    );
    const completionGate =
      report.kind === 'exempt'
        ? { allow: true, reason: 'report_without_changes' }
        : report.kind === 'violation'
          ? { allow: false, reason: 'report_declared_with_changes' }
          : await evaluateCompletionGate(
              gateSession?.worktreePath ?? null,
              savedContent,
              preferredBaseBranchForVerify,
              taskId,
            );
    if (!completionGate.allow) {
      verifyGateBlocked = true;
      // Repeated empty diffs are not evidence that the requirements are met.
      const receipt = params.completionReceipt;
      if (!receipt || receipt.taskId !== taskId) throw new Error('Missing reviewed verify receipt');
      // The task is under review at in_progress (task 1687), not verify_done.
      await blockReviewedEmptyDiff(prisma, receipt, completionGate.reason, VERIFY_REVIEW_STATUS);
      log.warn(
        { taskId, reason: completionGate.reason },
        '[Workflow] verify passed but the diff does not match the deliverable — blocking',
      );
    }
  }

  // A verdict from a model that may not review (tier table), sits below the
  // executor, or is not confirmed by the run's report is not a verification:
  // hold it for a human instead of letting it reach the jury and commit/PR
  // (G2 routing1 item 5). NOTE: Also for conflict-resolution tasks — their PR
  // already exists, and a PR existing must not exempt the verdict (re-review
  // item 3). The save is mid-run, so an unreported model DEFERS completion.
  if (fileType === 'verify' && newStatus === 'verify_done' && !verifyGateBlocked) {
    const eligibility = await holdIfVerifierIneligible({
      taskId,
      fromStatus: VERIFY_REVIEW_STATUS,
      source: 'http_save',
      phase: 'in_run',
      reliefMode: 'pending',
      baseline: params.baseline,
    });
    if (eligibility.outcome === 'deferred') completionDeferred = true;
    else if (eligibility.outcome === 'relief_pending') reliefPending = true;
    else if (eligibility.outcome !== 'ok') verifyGateBlocked = true;
  }

  return {
    verifyGateBlocked,
    completionDeferred,
    reliefPending,
    conflictTask,
    isConflictResolutionTask,
    preferredBaseBranchForVerify,
    ...(zeroDiffTarget ? { zeroDiffTarget } : {}),
  };
}
