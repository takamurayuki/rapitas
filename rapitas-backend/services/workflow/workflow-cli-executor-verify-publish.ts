/**
 * workflow-cli-executor-verify-publish
 *
 * The CLI verify epilogue's last stage: jury and eligibility before publishing,
 * commit/PR, and settling the result into completion, a hold or a block. Moved
 * out of workflow-cli-executor-verify-gate.ts (file-size limit, task 2023). Not
 * responsible for deciding that the report passed.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { AutoCommitLoader } from './workflow-cli-executor-verify-gate';
import type { RoleTransition, WorkflowAdvanceResult } from './workflow-types';
import type { TransitionActor } from './transition-recorder';
import type { CompletionReviewReceipt } from './requirement-replan-commit';
import type { EligibilityPhase } from './verifier-eligibility';
import type { ResolutionBaseline } from './publish/override/resolution-baseline';
import {
  isAwaitingRequiredMerge,
  isAwaitingStagedPrCompletion,
} from './verify-settle-artifact-recovery';
import { holdForRequiredMerge } from './required-merge-hold';
import { taskHasLinkedPr } from './workflow-cli-executor-helpers';
import { waitForInFlightPr, PR_CREATION_IN_FLIGHT_ERROR } from './pr-in-flight-wait';
import * as finalizeStep from './verify-gate-finalize';
import { holdPublishWait, publicationStateAfter } from './github-outage/publish-wait';
import type { PublicationState } from './github-outage/publish-wait';
import { blockVerifyWithoutRequiredPr } from './workflow-cli-executor-pr-missing-block';
import { publicationFailureMetadata } from './publish/publication-failure-metadata';
import { gateScreenMockBeforeCliPr } from './workflow-cli-executor-screen-mock-gate';

// NOTE: Same logger name as the executor body.
const log = createLogger('workflow-cli-executor');

/**
 * Publish a reviewed, passing verify.md and settle the task.
 *
 * @param params - What the verify gate decided so far / 検証ゲートまでの判断
 * @returns The phase status the epilogue reports / エピローグが報告する状態
 */
export async function publishReviewedVerify(params: {
  taskId: number;
  transition: RoleTransition;
  session: { id: number };
  currentWfStatus: string;
  fileContent: string | null;
  resolvedWorktreePath: string | null;
  completionReceipt: CompletionReviewReceipt | undefined;
  eligibilityInput: {
    taskId: number;
    fromStatus: string;
    source: 'cli_epilogue';
    sessionId: number;
    phase: EligibilityPhase;
    baseline: ResolutionBaseline | undefined;
  };
  stopAt: WorkflowAdvanceResult['status'];
  /** Supplied by the verify gate, which owns the baselined services-to-routes edge. */
  loadAutoCommit: AutoCommitLoader;
  finalize: (cause: 'verify_passed' | 'verify_no_change_confirmed') => Promise<unknown>;
}): Promise<WorkflowAdvanceResult['status']> {
  const { taskId, transition, session, currentWfStatus, fileContent } = params;
  const { resolvedWorktreePath, completionReceipt, eligibilityInput, stopAt, finalize } = params;
  let phaseStatus: WorkflowAdvanceResult['status'];
  const { holdIfVerifierIneligible } = await import('./verifier-eligibility');
  // 既存 PR のリンクがあっても、今回の変更を届けるために公開処理を行う。
  let prSatisfied = false;
  let prRequested = true;
  let prError: string | undefined;
  let failure: ReturnType<typeof publicationFailureMetadata> = {};
  let publication: PublicationState = 'normal';
  let noChangeCompletion = false;
  // Task 2023: a verifier that left a change behind did not confirm "no change".
  const shortcut = await import('./no-change-shortcut/completion');
  if (await shortcut.withdrawIfWorktreeChanged(taskId)) return 'research_done';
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
    if (jury.stop) return jury.phaseStatus ?? (currentWfStatus as WorkflowAdvanceResult['status']);
    const after = { ...eligibilityInput, reliefMode: 'evaluate' as const };
    if ((await holdIfVerifierIneligible(after)).outcome !== 'ok') return stopAt;
    // Shared commit/PR flow (pushes to an existing PR).
    const { performAutoCommitAndPR, isNoChangeCompletion } = await params.loadAutoCommit();
    if (!completionReceipt) throw new Error('Missing server completion review receipt');
    const { assertReviewedTaskCurrent } = await import('./requirement-replan-commit');
    await assertReviewedTaskCurrent(prisma, completionReceipt);
    const stopped =
      (await finalizeStep.yieldToOverridePublish(taskId, session, currentWfStatus)) ??
      (await gateScreenMockBeforeCliPr(taskId, completionReceipt, currentWfStatus));
    if (stopped !== null) return finalizeStep.asPhaseStatus(stopped);
    const acpr = await performAutoCommitAndPR(
      taskId,
      typeof fileContent === 'string' ? fileContent : '',
      { outageWait: { source: 'verify_cli' } },
    ).catch(() => ({}) as Awaited<ReturnType<typeof performAutoCommitAndPR>>);
    prRequested = acpr.requested ? acpr.requested.autoCreatePR : true;
    prSatisfied = !prRequested || acpr.autoPRResult?.success === true;
    prError = acpr.autoPRResult?.error ?? acpr.error;
    failure = publicationFailureMetadata(acpr);
    // Lost the PR-creation lock to the HTTP save's epilogue: the PR is
    // being made right now, so wait for it instead of blocking (task 1027).
    if (prRequested && !prSatisfied && prError === PR_CREATION_IN_FLIGHT_ERROR) {
      log.info({ taskId }, '[WorkflowCLIExecutor] PR creation in flight elsewhere — waiting');
      prSatisfied = await waitForInFlightPr(taskId);
    }
    publication = await publicationStateAfter(prisma, taskId, acpr);
    if (publication !== 'normal') prSatisfied = false;
    if (publication === 'normal' && prRequested && !prSatisfied) {
      prSatisfied = await taskHasLinkedPr(taskId);
      if (!prSatisfied) {
        const { adoptAgentCreatedPr } = await import('../github/agent-created-pr-adoption');
        prSatisfied = await adoptAgentCreatedPr(taskId);
      }
    }
    const filesChanged = acpr.autoCommitResult?.filesChanged;
    noChangeCompletion =
      (publication === 'normal' &&
        prRequested &&
        !prSatisfied &&
        isNoChangeCompletion({
          errorBlob: `${acpr.autoPRResult?.error ?? ''} ${acpr.autoCommitResult?.error ?? ''} ${acpr.error ?? ''}`,
          filesChanged,
        })) ||
      (await shortcut.shortcutConfirmsNoChange(taskId, publication, filesChanged));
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
      failure,
    });
    phaseStatus = currentWfStatus as WorkflowAdvanceResult['status'];
    // Both policy reads below fail closed so an unreadable policy keeps the task held.
  } else if (await isAwaitingRequiredMerge(taskId).catch(() => true)) {
    // The watcher completes after the required merge (task 895).
    await holdForRequiredMerge({
      taskId,
      fromStatus: currentWfStatus,
      actor: transition.role as TransitionActor,
      sessionId: session.id,
      source: 'WorkflowCLIExecutor',
    });
    phaseStatus = currentWfStatus as WorkflowAdvanceResult['status'];
  } else if (await isAwaitingStagedPrCompletion(taskId).catch(() => true)) {
    // Staged PR completion waits for CI (tasks 873/948).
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
  return phaseStatus;
}
