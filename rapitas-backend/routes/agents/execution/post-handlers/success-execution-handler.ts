/**
 * execution/success-execution-handler
 *
 * Handles a successfully-reported task execution: verification-failure
 * marker detection (with unauthorized-change revert), task/session
 * status updates, and dispatch to the AI review/commit/PR pipeline or
 * the next workflow phase.
 * Separated from execute-post-handler.ts to keep each file under 500 lines.
 */

import { prisma } from '../../../../config/database';
import { createLogger } from '../../../../config/logger';
import { updateSessionStatusWithRetry } from '../shared/session-helpers';
import { readSessionMode } from '../shared/session-mode';
import { reviewAndCommitWorktree } from './post-execution-review';
import { detectExecutionFailures } from '../shared/execution-output-validator';
import { blockOnFailureMarkers } from './success-execution-failure-block';
import { advanceManagedPlanningPhase } from './dev-mode-planning-advance';
import type { ExecuteTaskResult } from './execute-post-handler';

const log = createLogger('routes:agent-execution:success-execution-handler');

/** Parameters for handleSuccessfulExecution. */
export interface HandleSuccessfulExecutionParams {
  result: ExecuteTaskResult;
  taskIdNum: number;
  sessionId: number;
  configId: number;
  taskTitle: string;
  workDir: string;
  executionDir: string;
  branchName?: string;
}

/**
 * Handle an execution the worker reported as successful: failure-marker
 * triage, task/session status updates, and dispatch to either the review
 * pipeline, the dev-mode planning advance, or the workflow verify handler.
 *
 * @param params - Successful execution context / 成功した実行のコンテキスト
 */
export async function handleSuccessfulExecution(
  params: HandleSuccessfulExecutionParams,
): Promise<void> {
  const { result, taskIdNum, sessionId, configId, taskTitle, workDir, executionDir, branchName } =
    params;

  // NOTE: Workflow phase completion takes precedence over verification-failure
  // markers. When the agent followed the research → plan workflow, it may have
  // run tests during investigation that crashed (e.g. vitest EPERM on a fresh
  // worktree before the binary was warmed up). Those test failures are NOT
  // fatal — they are notes the agent took, and the actual deliverable
  // (research.md / plan.md / verify.md) was saved successfully via the
  // workflow API. Check workflowStatus FIRST so we don't punish a successful
  // planning phase for tests it ran along the way.
  const taskWorkflowState = await prisma.task
    .findUnique({ where: { id: taskIdNum }, select: { workflowStatus: true, status: true } })
    .catch(() => null);
  const planningStatuses = new Set([
    'research_done',
    'plan_created',
    'plan_approved',
    'verify_done',
  ]);
  // Task 1687: a passing verify.md under review / held sits at in_progress — that
  // run completed its phase too, and must not be blocked by failure markers.
  const { readVerifyReviewGate } =
    await import('../../../../services/workflow/verify-review-pending');
  const reviewGate = await readVerifyReviewGate(taskIdNum).catch(() => null);
  const completedPlanningPhase =
    (!!taskWorkflowState?.workflowStatus &&
      planningStatuses.has(taskWorkflowState.workflowStatus)) ||
    reviewGate !== null;
  // A task whose workflow already reached the terminal `completed` state (or
  // status `done`) SUCCEEDED — the post-run failure-signal heuristic must never
  // revert/block it. Conflict-resolution tasks legitimately print merge-conflict
  // output ("<<<<<<<", "competing", "失敗") that trips detectExecutionFailures,
  // so a task that completed via conflict_resolution_completed was being clobbered
  // back to `blocked` right after completing (the observed completed→blocked flip).
  const alreadyCompleted =
    taskWorkflowState?.workflowStatus === 'completed' || taskWorkflowState?.status === 'done';

  // NOTE: Some CLIs (codex, claude) report exit-0 even when verification
  // commands they ran (vitest, pnpm test, build) crashed mid-task. Treat
  // such sessions as failed ONLY when no workflow artifact exists — otherwise
  // the planning phase was successful and the test crashes are merely noise.
  // For codex agents (which run without workflow enforcement), the failure
  // markers are usually environmental (Windows AV blocking esbuild) — let
  // the AI review pipeline judge the diff instead of pre-emptively blocking.
  const failureSignals = detectExecutionFailures(result.output);
  const earlyAgentConfig = await prisma.aIAgentConfig
    .findUnique({ where: { id: configId }, select: { agentType: true } })
    .catch(() => null);
  const earlyIsCodexAgent = earlyAgentConfig?.agentType === 'codex';
  const blockedByMarkers = await blockOnFailureMarkers({
    taskId: taskIdNum,
    sessionId,
    configId,
    executionDir,
    signals: failureSignals,
    completedPlanningPhase,
    alreadyCompleted,
    isCodexAgentRun: earlyIsCodexAgent,
  });
  if (blockedByMarkers) return;
  if (failureSignals.length > 0 && completedPlanningPhase) {
    log.info(
      {
        taskId: taskIdNum,
        workflowStatus: taskWorkflowState?.workflowStatus,
        signals: failureSignals.map((s) => s.pattern),
      },
      '[API] Verification markers seen but agent successfully completed a workflow phase — keeping success state',
    );
  }
  if (failureSignals.length > 0 && earlyIsCodexAgent) {
    log.info(
      {
        taskId: taskIdNum,
        signals: failureSignals.map((s) => s.pattern),
      },
      '[API] Verification markers seen but agent is codex (no workflow enforcement) — letting AI review pipeline judge the diff instead of pre-emptively blocking',
    );
  }

  // Do NOT downgrade an already-COMPLETED task. A stray execution running on a
  // task whose workflowStatus is 'completed' (e.g. task 216: a researcher phase
  // fired ~16s after completion) would flip status done → in-progress and leave
  // an inconsistent gap (workflowStatus=completed / status=in-progress) with the
  // 完了 UI lost. A completed task is terminal; this run does not reopen it.
  if (taskWorkflowState?.workflowStatus === 'completed') {
    log.warn(
      { taskId: taskIdNum, sessionId },
      '[API] Execution finished on an already-completed task — keeping it completed (not downgrading to in-progress).',
    );
  } else {
    // NOTE: Keep task as in-progress until the full pipeline
    // (AI review → commit → PR → cleanup) completes. Only then mark as done.
    // Canonical task.status is hyphenated 'in-progress' (see StatusConfig); the
    // underscore form is the separate workflowStatus value. Writing the wrong
    // one left subtasks unrecognized by the UI and by status='in-progress'
    // queries, so they appeared stuck.
    //
    // Guarded against `blocked` as a compare-and-swap, NOT an if on the read
    // above: a workflow gate can block the task from inside the request the
    // agent itself made, i.e. concurrently with this handler. execute-setup
    // sets status='in-progress' when a run starts, so a task found blocked at
    // the END of a run was blocked BY that run — this handler must not undo it.
    // Observed on task 632: the adversarial gate blocked it at 04:00:45, this
    // write reinstated in-progress, and the reconciler's orphan pass then
    // requeued it to 'todo' — leaving todo/verify_done, a state no scheduler
    // or notification treats as actionable, so the task silently stalled.
    // NOTE: An in-progress task is not rewritten (task 1687): the write moves
    // updatedAt, which a review under way pins in its receipt — the passing
    // review then could not advance to verify_done (stale_task).
    const kept = await prisma.task
      .updateMany({
        where: { id: taskIdNum, status: { notIn: ['blocked', 'in-progress'] } },
        data: { status: 'in-progress' },
      })
      .catch((e: unknown) => {
        log.error({ err: e }, `[API] Failed to update task ${taskIdNum} to in_progress`);
        return { count: 0 };
      });
    if (kept.count === 0 && taskWorkflowState?.status === 'in-progress') {
      log.info(`[API] Task ${taskIdNum} already in_progress (pending review pipeline)`);
    } else if (kept.count === 0) {
      log.warn(
        { taskId: taskIdNum, sessionId },
        '[API] Task was blocked by a workflow gate during this run — leaving it blocked (not reinstating in-progress).',
      );
    } else {
      log.info(`[API] Task ${taskIdNum} kept as in_progress (pending review pipeline)`);
    }
  }

  await updateSessionStatusWithRetry(sessionId, 'completed', '[API]', 3);

  // Determine whether this execution belongs to a workflow phase. If so,
  // PR creation is the responsibility of `performAutoCommitAndPR` —
  // triggered when `verify.md` is saved at the end of the verifier phase.
  // Without this guard, the implementer phase finishes successfully and
  // would create the PR before the verifier had a chance to run, so the
  // user sees "PR created → 検証フェーズ" ordering. NOTE: an unreadable mode (undefined) read
  // as null used to send an implementer run to the review pipeline (G2 routing1 re-review 7).
  const sessionMode = await readSessionMode(sessionId);
  // Only the CODE-producing workflow phases (implementer/verifier) defer their
  // PR to the verify.md handler. A workflow-researcher/planner run via the
  // execute path produces NO code and must still auto-advance to the next phase
  // — otherwise a lightweight research run stalls at research_done with nothing
  // dispatching the implementer (the previous `startsWith('workflow-')` guard
  // wrongly skipped the researcher/planner advance too).
  const isWorkflowCodePhase =
    sessionMode === 'workflow-implementer' ||
    sessionMode === 'workflow-verifier' ||
    sessionMode === 'workflow-auto_verifier';

  if (isWorkflowCodePhase) {
    log.info(
      { taskId: taskIdNum, mode: sessionMode },
      '[API] Workflow code phase detected — skipping post-execution PR pipeline (verify.md handler will commit/PR after verification)',
    );
    // The verify.md save deferred completion while the model was unreported;
    // this route has no CLI epilogue to re-judge, so park it for a human.
    if (sessionMode !== 'workflow-implementer') {
      const { settleDeferredVerifierEligibility } =
        await import('../../../../services/workflow/verifier-eligibility-settle');
      await settleDeferredVerifierEligibility(taskIdNum, sessionId);
    }
  } else if (await advanceManagedPlanningPhase(taskIdNum)) {
    // Handled inside the helper: a dev-mode run that self-followed CLAUDE.md
    // and stopped after research/plan has been auto-advanced to the next
    // agent phase. No diff to commit yet, so the review pipeline is skipped.
  } else if (sessionMode === undefined) {
    log.warn({ taskId: taskIdNum, sessionId }, '[API] Session mode unknown — skipping PR pipeline');
  } else {
    // Pipeline: AI review → commit → PR → cleanup → mark task done
    reviewAndCommitWorktree({
      sessionMode,
      taskId: taskIdNum,
      taskTitle,
      sessionId,
      workDir,
      executionDir,
      branchName,
      executionOutput: result.output,
    }).catch((err) => {
      log.warn({ err, taskId: taskIdNum }, '[API] Post-execution review pipeline failed');
    });
  }
}
