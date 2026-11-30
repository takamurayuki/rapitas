/**
 * execution/execute-route
 *
 * POST /tasks/:id/execute — validates the task, acquires an execution lock,
 * re-checks a marked task for overlaps with running tasks (task 1594),
 * delegates DB/worktree setup to execute-setup.ts, launches the agent worker
 * asynchronously, and returns immediately with the new session ID.
 *
 * Related modules:
 * - execute-setup.ts         DB and worktree setup
 * - execute-post-handler.ts  Async result handling (task/session status, code review)
 * - instruction-builder.ts   Full instruction string assembly
 */

import { Elysia, t } from 'elysia';
import { createLogger } from '../../../../config/logger';
import { AgentWorkerManager } from '../../../../services/agents/agent-worker-manager';
import { agentRateLimiter } from '../../../../middleware/rate-limiter';
import { acquireTaskExecutionLock, releaseTaskExecutionLock } from '../shared/execution-lock';
import { getTaskExecutionLockOwner } from '../../../../services/agents/task-execution-lock';
import {
  prepareManualExecution,
  settleManualExecution,
} from '../shared/manual-execution-settlement';
import { handleExecuteResult } from '../post-handlers/execute-post-handler';
import { handleManualExecutionError } from '../post-handlers/manual-execution-error';
import { fetchAnalysisInfo } from '../shared/instruction-builder';
import { updateSessionStatusWithRetry } from '../shared/session-helpers';
import { resolveTaskForExecution } from '../../../../services/task/task-resolver';
import { resolveEffectiveAutoApprovePlan } from '../../../../services/workflow/plan-auto-approve';
import { resolveEffectiveWorkflowDisabled } from '../../../../services/workflow/workflow-disabled';
import { parseId } from '../../../../middleware/error-handler';
import {
  admitManualExecution,
  buildExecuteInstruction,
  checkExecutePreconditions,
  prepareExecutionDependencies,
  runExecuteSetup,
  selectExecutionAgent,
  type ExecuteRequestBody,
  type ExecuteStop,
} from './execute';

const log = createLogger('routes:agent-execution:execute');
const agentWorkerManager = AgentWorkerManager.getInstance();

export const executeRoute = new Elysia().post(
  '/tasks/:id/execute',
  async (context) => {
    const ip = context.headers?.['x-forwarded-for'] || 'local';
    if (
      !agentRateLimiter(
        context.set as { status?: number | string; headers: Record<string, string> },
        ip,
      )
    ) {
      return { success: false, error: 'Too many requests. Please try again later.' };
    }
    const params = context.params as { id: string };
    const body = (context.body ?? {}) as ExecuteRequestBody;
    const taskIdNum = parseId(params.id, 'task ID');
    const { agentConfigId, timeout, branchName, useTaskAnalysis, sessionId } = body;

    const task = await resolveTaskForExecution(taskIdNum);
    if (!task) {
      context.set.status = 404;
      return { error: 'Task not found' };
    }

    // Task-level Task.workflowDisabled OR the global
    // UserSettings.workflowDisabledGlobally — see workflow-disabled.ts. Skips
    // complexity analysis (no mode to pick) and tells buildFullInstruction to
    // inject direct-implementation instructions instead of the phase-gated
    // research/plan workflow.
    const effectiveWorkflowDisabled = await resolveEffectiveWorkflowDisabled(taskIdNum);

    // Block manual execution while the theme's auto-run mode is active.
    // The scheduler owns exclusive control; allow only when no auto-run is running/paused.
    if (task.themeId) {
      const { isThemeAutoRunActive } =
        await import('../../../../services/workflow/auto-run/theme-auto-run-service');
      const autoRunActive = await isThemeAutoRunActive(task.themeId);
      if (autoRunActive) {
        context.set.status = 409;
        return {
          success: false,
          error: 'このテーマは自動実行モード中です。手動実行するには自動実行を停止してください。',
          code: 'AUTO_RUN_ACTIVE',
        };
      }
    }

    if (!acquireTaskExecutionLock(taskIdNum)) {
      log.warn(`[API] Duplicate execution rejected for task ${taskIdNum}: in-memory lock held`);
      context.set.status = 409;
      return { error: 'This task is already running. Please try again after completion.' };
    }
    const executionOwner = getTaskExecutionLockOwner(taskIdNum)!;
    const isCurrent = () => getTaskExecutionLockOwner(taskIdNum) === executionOwner;

    const earlyReturn = (response: Record<string, unknown>) => {
      releaseTaskExecutionLock(taskIdNum, executionOwner);
      return response;
    };
    // NOTE: The stages moved to ./execute return their early responses; only
    // this handler writes the status and releases the lock (task 1588 split).
    const stopWith = async (stop: ExecuteStop, failSessionId?: number) => {
      if (stop.failSession && failSessionId !== undefined) {
        await updateSessionStatusWithRetry(failSessionId, 'failed', '[API]', 1);
      }
      if (stop.status !== undefined) context.set.status = stop.status;
      return earlyReturn(stop.body);
    };

    return prepareManualExecution(taskIdNum, executionOwner, async () => {
      const pre = await checkExecutePreconditions({
        task,
        taskIdNum,
        body,
        workflowDisabled: effectiveWorkflowDisabled,
      });
      if ('stop' in pre) return stopWith(pre.stop);
      const { workDir, resolvedBaseBranch } = pre;

      // Before any session or worktree exists: a refusal must leave nothing behind.
      const admission = await admitManualExecution({
        task,
        taskIdNum,
        body,
        workflowDisabled: effectiveWorkflowDisabled,
        workDir,
        owner: executionOwner,
      });
      if ('stop' in admission) return stopWith(admission.stop);

      const setupOutcome = await runExecuteSetup({
        taskIdNum,
        taskTitle: task.title,
        taskDescription: task.description,
        taskThemeRepositoryUrl: task.theme?.repositoryUrl,
        taskStartedAt: task.startedAt,
        existingConfig: task.developerModeConfig,
        sessionId,
        branchName,
        baseBranch: resolvedBaseBranch,
        workDir,
        currentWorkflowStatus: task.workflowStatus,
        workflowDisabled: effectiveWorkflowDisabled,
      });
      if ('stop' in setupOutcome) return stopWith(setupOutcome.stop);
      const { developerModeConfig, session, worktreePath } = setupOutcome.setup;

      const agent = await selectExecutionAgent({ taskIdNum, sessionId: session.id, agentConfigId });
      if ('stop' in agent) return stopWith(agent.stop, session.id);
      const resolvedAgentConfigId = agent.agentConfigId;
      const resolvedModelOverride = agent.modelOverride;

      const { fullInstruction, researchMode: effectiveResearchMode } =
        await buildExecuteInstruction({
          task,
          taskIdNum,
          body,
          roleAgent: agent.roleAgent,
          agentConfigId: resolvedAgentConfigId,
          worktreePath,
          workflowDisabled: effectiveWorkflowDisabled,
        });
      // We capture codex's final assistant message from STDOUT, NOT via the
      // CLI's --output-last-message flag: that flag needs file-write permission
      // in the sandbox, which contradicts the read-only investigation contract.
      const researchTempOutputFile = null;

      const analysisInfo =
        useTaskAnalysis && developerModeConfig
          ? await fetchAnalysisInfo(developerModeConfig.id)
          : undefined;

      const executionDir = worktreePath;

      await prepareExecutionDependencies({
        task,
        taskIdNum,
        executionDir,
        researchMode: effectiveResearchMode,
      });

      // Resolve the EFFECTIVE auto-approve (task OR global OR subtask) so the
      // prompt's "proceed to implementation vs. stop and wait" branch matches what
      // maybeAutoApprovePlan will actually do. Without this, a globally-enabled
      // auto-approve left the prompt saying "stop", so the run ended at plan.md.
      const effectiveAutoApprovePlan = await resolveEffectiveAutoApprovePlan(taskIdNum);

      // NOTE: Execute in worktree directory for git isolation. We launch the
      // agent CLI immediately (no install gate) for fast UI feedback. The agent
      // worker spawns the codex/claude CLI process and the user starts seeing
      // output within ~2-3s instead of after the 30-90s install window.
      if (!isCurrent()) {
        context.set.status = 409;
        return earlyReturn({ success: false, error: 'Execution was cancelled during preparation' });
      }
      // The re-check mark is consumed only now, so a run that never launched is checked again.
      // NOTE: Not awaited — a stop arriving during an await would consume without launching.
      void admission.consume?.();
      void settleManualExecution(
        agentWorkerManager.executeTask(
          {
            id: taskIdNum,
            title: task.title,
            description: fullInstruction,
            context: task.executionInstructions || undefined,
            workingDirectory: executionDir,
            autoApprovePlan: effectiveAutoApprovePlan,
            // Research mode: codex must run with --sandbox=read-only and
            // capture its final message via -o <tempfile>.
            investigationMode: effectiveResearchMode || undefined,
            outputLastMessageFile: researchTempOutputFile ?? undefined,
          },
          {
            taskId: taskIdNum,
            sessionId: session.id,
            agentConfigId: resolvedAgentConfigId,
            workingDirectory: executionDir,
            timeout,
            analysisInfo,
            // NOTE: Task detail execution has its own completion gate in
            // execute-post-handler/post-execution-review. The generic orchestrator
            // must not mark the task done just because the CLI process exited 0.
            autoCompleteTask: false,
            investigationMode: effectiveResearchMode || undefined,
            outputLastMessageFile: researchTempOutputFile ?? undefined,
            // Per-role model override (explicit pin or SmartRouter auto-pick).
            modelIdOverride: resolvedModelOverride,
          },
        ),
        {
          taskId: taskIdNum,
          owner: executionOwner,
          onResult: (result) =>
            handleExecuteResult({
              isExecutionCurrent: isCurrent,
              result,
              taskIdNum,
              sessionId: session.id,
              mode: effectiveResearchMode ? 'research' : 'development',
              researchTempOutputFile,
              configId: developerModeConfig.id,
              taskTitle: task.title,
              workDir,
              executionDir,
              branchName,
            }),
          onError: (cause) => handleManualExecutionError(cause, taskIdNum, session.id, isCurrent),
        },
      );

      return {
        success: true,
        message: 'Task execution started',
        sessionId: session.id,
        taskId: taskIdNum,
      };
    });
  },
  {
    params: t.Object({
      id: t.String(),
    }),
    // Explicit body schema: rejects unexpected/extra fields and non-JSON
    // content types (e.g. a form-urlencoded CSRF POST) at the framework layer,
    // before any handler logic runs. All fields optional — callers may execute
    // with just the path param.
    body: t.Optional(
      t.Object(
        {
          agentConfigId: t.Optional(t.Number()),
          workingDirectory: t.Optional(t.String()),
          timeout: t.Optional(t.Number()),
          instruction: t.Optional(t.String()),
          branchName: t.Optional(t.String()),
          baseBranch: t.Optional(t.String()),
          useTaskAnalysis: t.Optional(t.Boolean()),
          optimizedPrompt: t.Optional(t.String()),
          sessionId: t.Optional(t.Number()),
          attachments: t.Optional(t.Array(t.Any())),
          mode: t.Optional(t.Union([t.Literal('research'), t.Literal('development')])),
        },
        { additionalProperties: false },
      ),
    ),
  },
);
