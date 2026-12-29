/**
 * Workflow CLI Executor Epilogue
 *
 * Post-execution steps for a CLI phase run: resolves the resulting phase
 * status (advancing the workflow forward-only, delegating verify-specific
 * gating to workflow-cli-executor-verify-gate), runs the research/plan critic,
 * the criteria review, the first-plan size check and plan auto-approval. The
 * artifact harvest and read live in workflow-cli-executor-epilogue-artifact,
 * the status writes in workflow-cli-executor-epilogue-advance. Post-processing
 * (cleanup, AgentExecution flip, timeline, auto-advance) lives in
 * workflow-cli-executor-postprocess. Not responsible for prompt building or
 * working-directory resolution.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { AgentOrchestrator } from '../agents/agent-orchestrator';
import { resolveTaskWorkflowState } from '../task/task-resolver';
import type { RoleTransition, WorkflowAdvanceResult } from './workflow-types';
import { maybeAutoApprovePlan } from './plan-auto-approve';
import { WF_STATUS_RANK } from './workflow-cli-executor-helpers';
import { resolveVerifyPhaseStatus } from './workflow-cli-executor-verify-gate';
import { registerVerifyCompletion } from './verify-completion-inflight';
import { requirementReplannedSince } from './requirement-replan-guard';
import { reserveCritique } from './phase-critic/critic-inflight';
import {
  loadPhaseArtifact,
  validatePhaseArtifact,
} from './workflow-cli-executor-epilogue-artifact';
import {
  advanceNoOutputPhase,
  writeForwardAdvance,
} from './workflow-cli-executor-epilogue-advance';
import { isWallClockTimeoutError } from './wall-clock-streak';

// NOTE: Moved to workflow-cli-executor-epilogue-artifact.ts to keep this file
// under the size limit; re-exported so workflow-cli-executor.ts keeps its import.
export { harvestInvestigationOutput } from './workflow-cli-executor-epilogue-artifact';

// NOTE: Same logger name as the executor body — keeps the observed log `name`
// field identical after the file split.
const log = createLogger('workflow-cli-executor');

type ExecuteTaskResult = Awaited<ReturnType<AgentOrchestrator['executeTask']>>;

/**
 * The size check after the first plan (#1615), held under a critique
 * reservation like the HTTP save so nothing approves the plan meanwhile.
 * Fails open: a broken check leaves the plan to the usual approval.
 *
 * @returns `withdrawn` when the plan was withdrawn, `asked` when a person is
 *   asked whether to split (#1632); neither may be approved / 退避・質問なら承認しない
 */
async function withdrawnForSplit(
  taskId: number,
  planContent: string,
  language: 'ja' | 'en',
): Promise<'withdrawn' | 'asked' | 'none'> {
  const release = reserveCritique(taskId);
  try {
    const { settleFirstPlanFit } = await import('./task-fit/task-fit-plan-split');
    const fit = await settleFirstPlanFit({ taskId, planContent, language });
    return fit.rolledBack ? 'withdrawn' : fit.asked ? 'asked' : 'none';
  } catch (err) {
    log.warn({ err, taskId }, '[WorkflowCLIExecutor] First-plan size check threw — proceeding');
    return 'none';
  } finally {
    // Released before maybeAutoApprovePlan, which treats a reservation as a pending critique.
    release();
  }
}

/**
 * Resolve the phase's resulting success/status/error after the agent run,
 * advancing the workflow status FORWARD only and delegating verify-specific
 * completion gating to resolveVerifyPhaseStatus.
 *
 * @param params - Epilogue inputs (task, transition, session, execute result, worktree, language) / エピローグ入力一式
 * @returns Effective success, resulting phase status, and phase error / 実効成功可否・フェーズステータス・エラー
 */
export async function runPhaseEpilogue(params: {
  taskId: number;
  transition: RoleTransition;
  session: { id: number };
  result: ExecuteTaskResult;
  resolvedWorktreePath: string | null;
  language: 'ja' | 'en';
  phaseStartedAt: Date;
}): Promise<{
  effectiveSuccess: boolean;
  phaseStatus: WorkflowAdvanceResult['status'];
  phaseError: string | undefined;
  superseded?: boolean;
}> {
  const { taskId, transition, session, result, resolvedWorktreePath, phaseStartedAt, language } =
    params;

  const updatedTask = await resolveTaskWorkflowState(taskId);
  const currentWfStatus = updatedTask?.workflowStatus || 'draft';
  if (await requirementReplannedSince(prisma, taskId, phaseStartedAt)) {
    log.info(
      { taskId, currentWfStatus },
      '[WorkflowCLIExecutor] Replan superseded this phase; skipping completion',
    );
    return {
      effectiveSuccess: false,
      phaseStatus: currentWfStatus as WorkflowAdvanceResult['status'],
      phaseError: 'Phase superseded by requirement replan',
      superseded: true,
    };
  }
  let effectiveSuccess = result.success;
  let phaseStatus = transition.nextStatus;
  let phaseError = effectiveSuccess ? undefined : result.errorMessage;

  if (!transition.outputFile) {
    await advanceNoOutputPhase({ taskId, transition, session, currentWfStatus, effectiveSuccess });
    // NOTE: Task 2015 — a successful run that paused on a question did not reach nextStatus.
    if (effectiveSuccess && currentWfStatus === 'awaiting_question') {
      phaseStatus = 'awaiting_question' as WorkflowAdvanceResult['status'];
    }
    return { effectiveSuccess, phaseStatus, phaseError };
  }
  const withFile = { ...transition, outputFile: transition.outputFile };
  const fileContent = await loadPhaseArtifact({
    taskId,
    transition: withFile,
    result,
    phaseStartedAt,
  });

  if (fileContent) {
    const validation = await validatePhaseArtifact({ taskId, transition: withFile, fileContent });

    const isVerifyPhase = transition.outputFile === 'verify';
    const curRank = WF_STATUS_RANK[currentWfStatus] ?? 0;
    const nextRank = WF_STATUS_RANK[transition.nextStatus] ?? 0;

    if (isVerifyPhase) {
      const work = resolveVerifyPhaseStatus({
        taskId,
        transition,
        session,
        currentWfStatus,
        fileContent,
        validation,
        resolvedWorktreePath,
      });
      // NOTE: Registered with no await in between (task 1678): the settle wait
      // otherwise saw nothing running once the verifier's exit grace passed and
      // blocked task 1597 while this was still committing / opening its PR.
      registerVerifyCompletion(taskId, work);
      phaseStatus = await work;
      if (phaseStatus === 'research_done') {
        return {
          effectiveSuccess: false,
          phaseStatus,
          phaseError: 'Phase superseded by requirement replan',
          superseded: true,
        };
      }
    } else if (
      currentWfStatus !== transition.nextStatus &&
      nextRank > curRank &&
      // A live question pause ranks 0, so the forward-only comparison alone
      // would advance right over it (task 551) — protect it explicitly.
      currentWfStatus !== 'awaiting_question'
    ) {
      await writeForwardAdvance({ taskId, transition, session, currentWfStatus, fileContent });

      // NOTE: The research/plan critic, on THIS path (#1303). Every save in
      // production arrives here — agents do not PUT, the epilogue harvests —
      // while the gate lived only on the PUT route, so it had judged nothing
      // in weeks. Same gate, same timeout and fail-open; before auto-approve,
      // since a rejected plan must not be approved.
      let criticRejected = false;
      if (transition.outputFile === 'research' || transition.outputFile === 'plan') {
        const { runPhaseCriticGate } =
          await import('../../routes/workflow/handlers/file-save/critic-gate');
        const gate = await runPhaseCriticGate({
          taskId,
          fileType: transition.outputFile,
          newStatus: transition.nextStatus,
          savedContent: fileContent,
          workflowMode: updatedTask?.workflowMode ?? null,
        }).catch((err: unknown) => {
          log.warn({ err, taskId }, '[WorkflowCLIExecutor] Phase critic gate threw — proceeding');
          return { newStatus: transition.nextStatus, criticRejection: null };
        });
        if (gate.criticRejection) {
          criticRejected = true;
          phaseStatus = gate.criticRejection.rolledBackTo as WorkflowAdvanceResult['status'];
        }
      }

      // Criteria before the plan (#1561): the researcher's criteria review
      // can stop a person's task at awaiting_question here, on the path most
      // research.md arrives by. A no-op when the HTTP save already asked.
      if (transition.outputFile === 'research' && !criticRejected) {
        const { settleCriteriaFromResearch } = await import('./research-criteria-review');
        const stopped = await settleCriteriaFromResearch(taskId, fileContent, (rejection) => {
          phaseStatus = rejection.rolledBackTo as WorkflowAdvanceResult['status'];
        });
        if (stopped) phaseStatus = 'awaiting_question' as WorkflowAdvanceResult['status'];
      }

      // Auto-approve plan when the user's settings allow it. Without
      // this, the orchestrator-driven planner phase would land on
      // `plan_created` and wait for a UI click — even when
      // `userSettings.autoApprovePlan = true` is enabled, because the
      // auto-approve helper used to live exclusively in the HTTP file
      // handler that the orchestrator path bypasses.
      const planFit =
        !criticRejected && transition.nextStatus === 'plan_created'
          ? await withdrawnForSplit(taskId, fileContent, language)
          : 'none';
      if (planFit === 'withdrawn') {
        // Withdrawn and split: the planner runs again on the narrowed scope.
        phaseStatus = 'research_done' as WorkflowAdvanceResult['status'];
      } else if (planFit === 'asked') {
        // A person decides the split first (#1632); nothing approves meanwhile.
        phaseStatus = 'awaiting_question' as WorkflowAdvanceResult['status'];
      } else if (!criticRejected && transition.nextStatus === 'plan_created') {
        const approval = await maybeAutoApprovePlan(taskId, language).catch((err) => {
          log.warn({ err, taskId }, '[WorkflowCLIExecutor] Plan auto-approval threw');
          return null;
        });
        if (approval?.autoApproved) {
          log.info(
            { taskId, reason: approval.reason },
            '[WorkflowCLIExecutor] Plan auto-approved after planner phase',
          );
          phaseStatus = 'plan_approved';
        } else if (['research_done', 'awaiting_question'].includes(approval?.newStatus ?? '')) {
          // Carved out (task 1622), or stopped for a question such as the mocks (#2056).
          phaseStatus = approval!.newStatus as WorkflowAdvanceResult['status'];
        }
      }
    } else {
      // Already at/past this phase's nextStatus (HTTP handler advanced it).
      phaseStatus = currentWfStatus as WorkflowAdvanceResult['status'];
      // The harvest may have overwritten an HTTP-saved plan: check it too (task 1679).
      if (transition.outputFile === 'plan' && currentWfStatus === 'plan_created') {
        const { applyPlanBreadthGate } = await import('./plan-breadth');
        const breadth = await applyPlanBreadthGate({ taskId, content: fileContent, language });
        if (breadth.bounced) phaseStatus = 'research_done' as WorkflowAdvanceResult['status'];
      }
    }
    if (!effectiveSuccess) {
      log.info(
        `[WorkflowCLIExecutor] Agent reported failure but ${transition.outputFile}.md exists, treating as success`,
      );
      effectiveSuccess = true;
    }
  } else if (currentWfStatus === 'awaiting_question') {
    // Not a failure: the agent found the request ambiguous and legitimately
    // saved question.md instead of transition.outputFile, pausing for the
    // user's answer. Without this branch, every such intake-question pause
    // was misreported as "file was not saved", which fed into the auto-run
    // scheduler's genuine-failure path (task.status -> 'blocked') even
    // though the task was only waiting on the user, not actually stuck.
    effectiveSuccess = true;
    phaseStatus = 'awaiting_question';
    phaseError = undefined;
    log.info(
      { taskId, role: transition.role, outputFile: transition.outputFile },
      '[WorkflowCLIExecutor] Agent paused for an intake question instead of saving the phase file — treating as a legitimate pause, not a failure',
    );
  } else {
    effectiveSuccess = false;
    phaseStatus = currentWfStatus as WorkflowAdvanceResult['status'];
    // Task 1715: keep a timeout's own message in front, or the repeat halt never sees
    // that a researcher / planner / verifier timed out.
    const timeoutPrefix = isWallClockTimeoutError(result.errorMessage)
      ? `${result.errorMessage} `
      : '';
    phaseError =
      `${timeoutPrefix}${transition.outputFile}.md was not saved. ` +
      'The workflow phase cannot be completed until the required file is written via the workflow API.';
    log.warn(
      {
        taskId,
        role: transition.role,
        outputFile: transition.outputFile,
        agentSuccess: result.success,
        outputLength: result.output?.length ?? 0,
      },
      '[WorkflowCLIExecutor] Required workflow file was not saved; treating phase as failed',
    );
  }

  return { effectiveSuccess, phaseStatus, phaseError };
}
