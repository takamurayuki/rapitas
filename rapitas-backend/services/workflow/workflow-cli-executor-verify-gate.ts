/**
 * Workflow CLI Executor Verify Gate
 *
 * Decides the verify phase's resulting workflow status for orchestrator /
 * queue-driven runs: honors an HTTP-completed state and fresh verify
 * rejections, blocks on hard validation failures or missing code changes,
 * requires a PR for completion (with the no-change classification), and
 * completes the task on full success. Not responsible for artifact harvesting
 * or non-verify status advancement.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { readWorkflowFile } from './workflow-file-utils';
import { isExpectedReplanHold } from './requirement-replan-policy';
import { RequirementReplanHeldError } from '../../middleware/error-handler';
import type { ZeroDiffVerifyValidation } from './zero-diff-pr-verify-claim';
import type { RoleTransition, WorkflowAdvanceResult } from './workflow-types';
import type { TransitionActor } from './transition-recorder';
import { evaluateCompletionGate } from './completion-gate';
import {
  isAwaitingRequiredMerge,
  isAwaitingStagedPrCompletion,
} from './verify-settle-artifact-recovery';
import { holdForRequiredMerge } from './required-merge-hold';
import { resolveHardFailVerify } from './verify-hard-fail-repair';
import {
  taskHasLinkedPr,
  wasVerifyValidationFailureJustRecorded,
} from './workflow-cli-executor-helpers';
import { waitForInFlightPr, PR_CREATION_IN_FLIGHT_ERROR } from './pr-in-flight-wait';
import * as finalizeStep from './verify-gate-finalize';
import { holdPublishWait, publicationStateAfter } from './github-outage/publish-wait';
import type { PublicationState } from './github-outage/publish-wait';
import { blockVerifyWithoutRequiredPr } from './workflow-cli-executor-pr-missing-block';

// NOTE: Same logger name as the executor body — keeps the observed log `name`
// field identical after the file split.
const log = createLogger('workflow-cli-executor');

/**
 * Resolve the phase status for a saved verify.md, mirroring the HTTP
 * file-save auto-complete so orchestrator / queue-driven runs (subtasks)
 * don't get stuck at verify_done with task.status still 'in-progress'.
 * A passing verify completes the task; a hard validation failure blocks it
 * for fix + re-verify.
 *
 * @param params - Verify-gate inputs (task, transition, session, current status, artifact, validation, worktree) / 検証ゲートの入力一式
 * @returns The phase status the executor should report / エピローグが報告すべきフェーズステータス
 */
export async function resolveVerifyPhaseStatus(params: {
  taskId: number;
  transition: RoleTransition;
  session: { id: number };
  currentWfStatus: string;
  fileContent: Awaited<ReturnType<typeof readWorkflowFile>>;
  validation: ZeroDiffVerifyValidation;
  resolvedWorktreePath: string | null;
}): Promise<WorkflowAdvanceResult['status']> {
  const { taskId, transition, session, fileContent, validation } = params;
  const { resolvedWorktreePath } = params;
  let phaseStatus: WorkflowAdvanceResult['status'];
  if (params.currentWfStatus === 'completed') return 'completed';
  // Task 1687: wait for an HTTP review of the same verify.md; it owns the outcome unless deferred.
  const behind = await finalizeStep.settleBehindHttpReview(taskId, params.currentWfStatus);
  if (!behind.proceed) return finalizeStep.asPhaseStatus(behind.status);
  const currentWfStatus = behind.status;
  const stopAt = finalizeStep.asPhaseStatus(currentWfStatus); // holds stay here (task 1687)
  const hardFail = !validation.ok && validation.severity >= 80;
  // The agent saved verify.md via the HTTP API during its run — if that
  // save was just REJECTED there (self-repair bounce or adversarial-review
  // FAIL), the rejection owns the task's next step. Running the completion
  // epilogue anyway would commit/PR/complete over the bounce (task 485).
  const { hasFreshVerifyRejection } = await import('./verify-self-repair');
  // Also honor a `verify_validation_failed` the HTTP save gate already
  // recorded moments ago — hasFreshVerifyRejection() doesn't cover that cause
  // (it owns terminal-block recording, not rejection-freshness detection), so
  // without this the epilogue below re-runs attemptVerifyRepair() a second
  // time and double-records the same failure as two transitions (task 720).
  const verifyRejected =
    (await hasFreshVerifyRejection(taskId)) ||
    (await wasVerifyValidationFailureJustRecorded(taskId));
  if (verifyRejected) {
    phaseStatus = currentWfStatus as WorkflowAdvanceResult['status'];
    log.warn(
      { taskId, currentWfStatus },
      '[WorkflowCLIExecutor] Verify was rejected by a fresh gate rejection — honoring it and skipping the completion epilogue',
    );
    return phaseStatus;
  }
  // The HTTP rejection owns the next action. Only review a still-admissible
  // artifact, and never treat an unreadable rejection history as approval.
  const { attemptRequirementReplan } = await import('./requirement-replan-service');
  let replan = await attemptRequirementReplan(prisma, taskId);
  // NOTE: The HTTP verify save runs the commit/PR pipeline in parallel and
  // writes the task row (githubPrId) while this review runs, so the review's
  // final re-read sees `stale_task`. Throwing it as a generic error blocked
  // trendline task 1528 after PR #26 was open, and the blocked-retry sweep
  // reset it to draft (2026-11-22). The review result is cached per content
  // snapshot, so one re-read settles it; a second stale_task still fails.
  if (!replan.committed && replan.reason === 'stale_task') {
    replan = await attemptRequirementReplan(prisma, taskId);
  }
  if (replan.committed) return 'research_done';
  if (replan.reason !== 'no_mismatch') {
    // NOTE: Expected state-guard holds (theme_paused etc.) must surface as the same
    // typed error as the HTTP save path (status-transition.ts) so the orchestrator
    // can treat them as a hold instead of a crash (task 1236).
    if (isExpectedReplanHold(replan.reason)) throw new RequirementReplanHeldError(replan.reason);
    throw new Error(`Requirement replan review held: ${replan.reason}`);
  }
  const finalize = (cause: 'verify_passed' | 'verify_no_change_confirmed') =>
    finalizeStep.finalizeReviewedVerify(replan.completionReceipt, session.id, cause);
  if (hardFail) {
    // Extracted to verify-hard-fail-repair.ts (file-size split); unchanged.
    phaseStatus = await resolveHardFailVerify({
      taskId,
      transition,
      session,
      currentWfStatus,
      fileContent,
      validation,
    });
  } else {
    const eligibilityInput = {
      taskId,
      fromStatus: currentWfStatus,
      source: 'cli_epilogue' as const,
      sessionId: session.id,
      phase: 'after_run' as const,
    };
    const receipt = replan.completionReceipt;
    if (receipt?.review?.verdict.kind === 'no_mismatch' || validation.zeroDiffClaim) {
      const { inspectZeroDiffTarget, settleZeroDiffConflict } =
        await import('./zero-diff-pr-completion');
      const target = await inspectZeroDiffTarget(taskId, resolvedWorktreePath);
      if (target.kind !== 'not_applicable' || validation.zeroDiffClaim) {
        if (!receipt || receipt.taskId !== taskId)
          throw new Error('Missing server completion review receipt');
        const { holdIfVerifierIneligible } = await import('./verifier-eligibility');
        const eligibility = await holdIfVerifierIneligible({
          ...eligibilityInput,
          reliefMode: 'evaluate',
        });
        if (eligibility.outcome !== 'ok' || !validation.ok) return stopAt;
        const settled = await settleZeroDiffConflict({
          receipt,
          target,
          workflowStatus: currentWfStatus,
          claim: validation.zeroDiffClaim,
          sessionId: session.id,
        });
        return settled === 'completed' ? 'completed' : stopAt;
      }
    }
    // 通常の空差分には verify.md に根拠が必要。
    const gate = await evaluateCompletionGate(
      resolvedWorktreePath,
      typeof fileContent === 'string' ? fileContent : '',
      undefined,
      taskId,
    );
    if (!gate.allow) {
      // Extracted to workflow-cli-executor-no-change-block.ts (file-size split); unchanged.
      const { blockVerifyWithoutChanges } = await import('./workflow-cli-executor-no-change-block');
      phaseStatus = await blockVerifyWithoutChanges({
        taskId,
        currentWfStatus,
        actor: transition.role as TransitionActor,
        sessionId: session.id,
        reason: gate.reason,
      });
    } else {
      // 既存 PR があっても、差分審査の前後で検証者の適格性を判定する。
      const { holdIfVerifierIneligible } = await import('./verifier-eligibility');
      const first = await holdIfVerifierIneligible({ ...eligibilityInput, reliefMode: 'pending' });
      if (first.outcome !== 'ok' && first.outcome !== 'relief_pending') return stopAt;
      // 既存 PR のリンクがあっても、今回の変更を届けるために公開処理を行う。
      let prSatisfied = false;
      let prRequested = true;
      let prError: string | undefined;
      let publication: PublicationState = 'normal';
      // No-diff / already-implemented classification: PR creation failed because
      // there is nothing to land, so complete as a no-change result (PR required
      // ONLY for actual changes). The shared classifier excludes base-branch
      // errors and real committed changes (task 485). Mirrors the HTTP handler.
      let noChangeCompletion = false;
      if (!prSatisfied) {
        // NOTE: Same jury the HTTP verify.md save runs, BEFORE commit/PR. A
        // harvested verify.md (agent never PUT it) used to reach
        // performAutoCommitAndPR here without any independent review. Skipped
        // when the HTTP pipeline already judged this exact artifact.
        const { runFallbackJuryGate } = await import('./verify-fallback-jury-gate');
        const jury = await runFallbackJuryGate({
          taskId,
          currentWfStatus,
          verifyContent: typeof fileContent === 'string' ? fileContent : '',
          worktreePath: resolvedWorktreePath,
          actor: transition.role as TransitionActor,
          sessionId: session.id,
        });
        if (jury.stop)
          return jury.phaseStatus ?? (currentWfStatus as WorkflowAdvanceResult['status']);
        const after = { ...eligibilityInput, reliefMode: 'evaluate' as const };
        if ((await holdIfVerifierIneligible(after)).outcome !== 'ok') return stopAt;
        // Shared commit/PR flow (pushes to an existing PR); a pre-existing PR is
        // re-confirmed via taskHasLinkedPr. Dynamic import avoids an import cycle.
        const { performAutoCommitAndPR, isNoChangeCompletion } =
          await import('../../routes/workflow/workflow-auto-commit');
        if (!replan.completionReceipt) throw new Error('Missing server completion review receipt');
        const { assertReviewedTaskCurrent } = await import('./requirement-replan-commit');
        await assertReviewedTaskCurrent(prisma, replan.completionReceipt);
        const acpr = await performAutoCommitAndPR(
          taskId,
          typeof fileContent === 'string' ? fileContent : '',
          { outageWait: { source: 'verify_cli' } },
        ).catch(() => ({}) as Awaited<ReturnType<typeof performAutoCommitAndPR>>);
        prRequested = acpr.requested ? acpr.requested.autoCreatePR : true;
        prSatisfied =
          !prRequested || acpr.autoPRResult?.success === true || (await taskHasLinkedPr(taskId));
        prError = acpr.autoPRResult?.error ?? acpr.error;
        // Lost the PR-creation lock to the HTTP save's epilogue: the PR is
        // being made right now, so wait for it instead of blocking (task 1027).
        if (prRequested && !prSatisfied && prError === PR_CREATION_IN_FLIGHT_ERROR) {
          log.info({ taskId }, '[WorkflowCLIExecutor] PR creation in flight elsewhere — waiting');
          prSatisfied = await waitForInFlightPr(taskId);
        }
        // Task 1732: a waiting or unpublished commit overrides any PR already on record.
        publication = await publicationStateAfter(prisma, taskId, acpr);
        if (publication !== 'normal') prSatisfied = false;
        // An agent that created its own PR (CLAUDE.md step 6) leaves no local
        // link, so every lookup above reports "no PR" over work that landed.
        if (publication === 'normal' && prRequested && !prSatisfied) {
          const { adoptAgentCreatedPr } = await import('../github/agent-created-pr-adoption');
          prSatisfied = await adoptAgentCreatedPr(taskId);
        }
        noChangeCompletion =
          publication === 'normal' &&
          prRequested &&
          !prSatisfied &&
          isNoChangeCompletion({
            errorBlob: `${acpr.autoPRResult?.error ?? ''} ${acpr.autoCommitResult?.error ?? ''} ${acpr.error ?? ''}`,
            filesChanged: acpr.autoCommitResult?.filesChanged,
          });
      }

      if (publication === 'waiting') {
        // GitHub outage: hold, with no block and no retry count; the resume loop publishes.
        const actor = transition.role as TransitionActor;
        const held = { taskId, actor, sessionId: session.id, source: 'verify_cli' };
        await holdPublishWait(held);
        phaseStatus = currentWfStatus as WorkflowAdvanceResult['status'];
      } else if (noChangeCompletion) {
        await finalize('verify_no_change_confirmed');
        phaseStatus = 'completed';
        log.info(
          { taskId, prError },
          '[WorkflowCLIExecutor] verify passed with NO diff (already implemented) — completing WITHOUT a PR.',
        );
      } else if (prRequested && !prSatisfied) {
        await blockVerifyWithoutRequiredPr({
          taskId,
          workflowStatus: currentWfStatus,
          actor: transition.role as TransitionActor,
          sessionId: session.id,
          prError,
        });
        phaseStatus = currentWfStatus as WorkflowAdvanceResult['status'];
        // Fail CLOSED on an unreadable automation policy: it cannot prove the
        // merge is NOT required, and a wrong completion is irreversible whereas
        // holding self-heals on the next tick.
      } else if (await isAwaitingRequiredMerge(taskId).catch(() => true)) {
        // A PR exists and autoMergePR was REQUESTED — PR creation is not the
        // completion point. Mirror the HTTP pipeline's `merge` landing mode
        // (verify-commit-pr-pipeline.ts): hold at verify_done and let the
        // AutoMergeWatcher complete the task once GitHub reports the PR merged.
        // Without this, orchestrator/queue-driven runs (auto-run, subtasks)
        // completed on PR creation alone (task 895).
        await holdForRequiredMerge({
          taskId,
          fromStatus: currentWfStatus,
          actor: transition.role as TransitionActor,
          sessionId: session.id,
          source: 'WorkflowCLIExecutor',
        });
        phaseStatus = currentWfStatus as WorkflowAdvanceResult['status'];
        // Fail CLOSED here too: an unreadable staged-completion check cannot
        // prove CI has gone green, and holding self-heals on the next tick
        // whereas a wrong completion (task 873) is irreversible.
      } else if (await isAwaitingStagedPrCompletion(taskId).catch(() => true)) {
        // `pr` mode + staged completion: PR creation is not the completion
        // point either — mirror the HTTP pipeline's `pr` landing mode
        // (verify-commit-pr-pipeline.ts). Without this, orchestrator/queue-
        // driven runs (auto-run, subtasks) completed on PR creation alone
        // with no CI/merge check at all (task 873/948).
        await holdForRequiredMerge({
          taskId,
          fromStatus: currentWfStatus,
          actor: transition.role as TransitionActor,
          sessionId: session.id,
          source: 'WorkflowCLIExecutor (staged pr)',
        });
        phaseStatus = currentWfStatus as WorkflowAdvanceResult['status'];
      } else {
        await finalize('verify_passed');
        phaseStatus = 'completed';
      }
    }
  }

  return phaseStatus;
}
