/**
 * TaskExecutor
 *
 * Handles the execution logic for new tasks.
 * Preparation and release live in task-executor-setup.ts, post-run handling in
 * task-executor-completion.ts.
 */
import { ExecutionCancelledError } from '../execution-cancelled-error';
import { agentFactory } from '../agent-factory';
import { resolveAgentConfig } from './task-agent-config';
import type { AgentTask, AgentExecutionResult } from '../base-agent';
import type { AgentConfigInput } from '../agent-factory';
import { createLogger } from '../../../config/logger';
import type { ExecutionOptions, OrchestratorContext } from './types';
import { saveExecutionResult, emitResultEvent, handleExecutionError } from './execution-helpers';
import { buildShutdownErrorMessage } from './shutdown-error';
import { checkNeedsFallback } from './fallback-decision';
import { isSessionResumeFailure } from '../session-resume-detector';
import { executeWithFallbackAgent } from './fallback-executor';
import { withLlmCallScope, getLlmCallCount } from '../../../utils/llm-call-context';
import {
  createExecutionResources,
  setupAgentHandlers,
  loadPreviousOutput,
  buildTaskWithContext,
  releaseExecutionResources,
} from './task-executor-setup';
import { mergeFallbackSegmentTime, handleExecutionSuccess } from './task-executor-completion';
import { settleUnfinishedExecution } from './unfinished-execution-settlement';

export { mergeFallbackSegmentTime, autoCompleteTaskDurable } from './task-executor-completion';

const logger = createLogger('task-executor');

/**
 * Build the initial message shown at execution start.
 */
function buildInitialMessage(
  agentConfig: AgentConfigInput,
  previousOutput: string,
  continueFromPrevious?: boolean,
): string {
  const agentLabel = agentConfig.modelId
    ? `${agentConfig.name} (${agentConfig.type}, model: ${agentConfig.modelId})`
    : `${agentConfig.name} (${agentConfig.type})`;

  if (continueFromPrevious && previousOutput) {
    return previousOutput + '\n[継続実行] 追加指示の実行を開始します...\n';
  }

  return `[実行開始] タスクの実行を開始します...\n[エージェント] ${agentLabel}\n`;
}

/**
 * Execute a task.
 */
export async function executeTask(
  ctx: OrchestratorContext,
  task: AgentTask,
  options: ExecutionOptions,
): Promise<AgentExecutionResult> {
  // NOTE: Early guard — prevents AgentExecution DB record from being created during shutdown.
  if (ctx.isShuttingDown) {
    throw new Error(buildShutdownErrorMessage('start new execution'));
  }

  // Resolve agent configuration
  let { agentConfig, resolvedAgentConfigId } = await resolveAgentConfig(ctx, options);
  const agent = agentFactory.createAgent(agentConfig);

  // Create execution resources
  const setup = await createExecutionResources(
    ctx,
    agent,
    agentConfig,
    resolvedAgentConfigId,
    task,
    options,
  );
  const { execution, state, agentInfo, fileLogger, logManager } = setup;
  const cleanupLogHandler = logManager.cleanup;
  const agentIds = new Set([agent.id]);

  // Everything after registration is covered: a throw outside this block would
  // leave the run counted as active until the next restart, which it blocks.
  try {
    // Check for shutdown
    if (ctx.isShuttingDown) {
      const shutdownMsg = buildShutdownErrorMessage('start new execution');
      fileLogger.logWarn(shutdownMsg);
      throw new Error(shutdownMsg);
    }

    // Setup handlers
    setupAgentHandlers(ctx, agent, setup, options);

    // Emit start event
    ctx.emitEvent({
      type: 'execution_started',
      executionId: execution.id,
      sessionId: options.sessionId,
      taskId: options.taskId,
      data: {
        agentType: agentConfig.type,
        agentName: agentConfig.name,
        modelId: agentConfig.modelId,
      },
      timestamp: new Date(),
    });

    // Load previous output for continuation
    const previousOutput = await loadPreviousOutput(ctx, execution.id, options);
    const initialMessage = buildInitialMessage(
      agentConfig,
      previousOutput,
      options.continueFromPrevious,
    );
    state.output = initialMessage;

    await ctx.prisma.agentExecution.update({
      where: { id: execution.id },
      data: { status: 'running', startedAt: new Date(), output: initialMessage },
    });

    try {
      // The full task (with RAG / CLI context) is what any NEW session must get;
      // built once, and only when needed.
      let fullTask: AgentTask | undefined;
      const buildFullTask = async () =>
        (fullTask ??= await buildTaskWithContext(
          { ...task, description: options.freshSessionPrompt ?? task.description },
          options,
        ));
      // A short resume body goes as is: the conversation already holds the context.
      const taskToRun: AgentTask =
        options.freshSessionPrompt && agentConfig.resumeSessionId
          ? {
              ...task,
              analysisInfo: options.analysisInfo,
              investigationMode: options.investigationMode ?? task.investigationMode,
              investigationOutputType:
                options.investigationOutputType ?? task.investigationOutputType,
              outputLastMessageFile: options.outputLastMessageFile ?? task.outputLastMessageFile,
            }
          : await buildFullTask();

      // Execute agent (wrapped in ALS scope to capture sendAIMessage calls from main process)
      let result = await withLlmCallScope(async () => {
        options.assertExecutionAllowed?.();
        let r = await agent.execute(taskToRun);
        logger.info(
          `[TaskExecutor] Execution result - success: ${r.success}, waitingForInput: ${r.waitingForInput}, questionType: ${r.questionType}, question: ${r.question?.substring(0, 100)}`,
        );

        // A resumed CLI session can be gone on the CLI's side (pruned transcript,
        // or a worktree recreated between attempts). That is a latency
        // optimisation failing, NOT a task failure — retry once cold rather than
        // failing the phase. The new session gets the full prompt, because a short
        // resume body (freshSessionPrompt set) is not self-contained.
        // Deliberately placed before the provider-fallback check so a missing
        // session is never misread as a provider outage.
        if (agentConfig.resumeSessionId && isSessionResumeFailure(r, agentConfig.resumeSessionId)) {
          logger.warn(
            { taskId: options.taskId, resumeSessionId: agentConfig.resumeSessionId },
            '[TaskExecutor] --resume rejected by the CLI — retrying once as a fresh session',
          );
          fileLogger.logWarn(
            `--resume ${agentConfig.resumeSessionId} was rejected. Retrying as a fresh session.`,
            {
              claudeSessionId: agentConfig.resumeSessionId,
              fallbackStage: 'phase_resume_coldstart',
            },
          );
          await agentFactory.removeAgent(agent.id);
          agentConfig = { ...agentConfig, resumeSessionId: undefined, continueConversation: false };
          const freshAgent = agentFactory.createAgent(agentConfig);
          agentIds.add(freshAgent.id);
          agentInfo.agent = freshAgent;
          setupAgentHandlers(ctx, freshAgent, setup, options);
          const coldTask = await buildFullTask();
          options.assertExecutionAllowed?.();
          r = await freshAgent.execute(coldTask);
        }

        // Check for fallback need
        const { needsFallback, errorBlob } = await checkNeedsFallback(
          r,
          agentConfig.type,
          options.disableFallback,
          execution.id,
        );

        // Execute fallback if needed
        let fallbackSucceeded = false;
        if (needsFallback && !options.disableFallback) {
          const taskWithAnalysis = await buildFullTask();
          const fallbackResult = await executeWithFallbackAgent(
            { ctx, execution, state, agentInfo, fileLogger, logManager, options, taskWithAnalysis },
            errorBlob,
            agentConfig,
          );

          if (fallbackResult.result.failureType === 'cancelled')
            r = mergeFallbackSegmentTime(r, fallbackResult.result);
          if (fallbackResult.newAgentConfig) {
            // NOTE: keep the primary run's CLI segment time — replacing the
            // result wholesale would discard it and under-record executionTimeMs.
            r = mergeFallbackSegmentTime(r, fallbackResult.result);
            fallbackSucceeded = fallbackResult.fallbackSucceeded;
            agentConfig = fallbackResult.newAgentConfig;
            resolvedAgentConfigId = fallbackResult.newConfigId;
          }
        }

        // Mark as failed if fallback didn't succeed — but only when the original
        // run itself failed (success:false). If the primary agent exited cleanly
        // (success:true) and we detected a possible provider error in its output
        // but have no fallback, trust the exit-0 result rather than overriding
        // it to failure. Codex CLI exits 0 on quota errors; Claude CLI does not,
        // so a clean Claude exit reliably means the run completed.
        if (needsFallback && !fallbackSucceeded && !r.success) {
          r = {
            ...r,
            errorMessage:
              r.errorMessage ||
              'Provider failure detected and no fallback agent completed successfully',
          };
        }

        // Merge Tier 2 (ALS sendAIMessage calls) into Tier 1 (CLI num_turns / API apiCalls)
        const alsCount = getLlmCallCount();
        if (alsCount > 0) {
          r = { ...r, llmCallCount: (r.llmCallCount ?? 0) + alsCount };
        }
        return r;
      });

      // Save result
      await saveExecutionResult(
        ctx.prisma,
        execution.id,
        options.sessionId,
        state,
        result,
        fileLogger,
        undefined,
        { investigationMode: options.investigationMode },
      );
      emitResultEvent(result, execution.id, options.sessionId, options.taskId, (event) =>
        ctx.emitEvent(event),
      );

      // Handle success (memory, auto-complete)
      handleExecutionSuccess(ctx, execution, result, agentConfig.type, options);

      return result;
    } catch (error) {
      await handleExecutionError(
        ctx.prisma,
        execution.id,
        options.sessionId,
        options.taskId,
        state,
        error,
        fileLogger,
        (event) => ctx.emitEvent(event),
        'Execution',
      );
      if (state.status === 'cancelled')
        throw new ExecutionCancelledError(
          'Execution cancelled; result persistence did not complete',
        );
      throw error;
    }
  } catch (error) {
    // A row left `running`/`pending` here is counted by the restart gate with nothing running.
    await settleUnfinishedExecution(ctx, execution.id, error);
    throw error;
  } finally {
    await releaseExecutionResources(ctx, {
      executionId: execution.id,
      fileLogger,
      cleanupLogs: cleanupLogHandler,
      agentIds,
    });
  }
}
