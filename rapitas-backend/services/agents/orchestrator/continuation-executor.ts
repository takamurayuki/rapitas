/**
 * ContinuationExecutor
 *
 * Handles continuation execution after question responses.
 * Preparation and release live in continuation-executor-setup.ts.
 * Agent config building lives in continuation-agent-config.ts.
 * Resume failure fallbacks live in fallback-handler.ts.
 * Timeout handling lives in timeout-handler.ts.
 */
import type { AgentExecutionResult } from '../base-agent';
import { createLogger } from '../../../config/logger';
import type { ExecutionOptions, OrchestratorContext } from './types';
import {
  saveExecutionResult,
  emitResultEvent,
  handleExecutionError,
  type LogChunkManager,
} from './execution-helpers';
import { isSessionResumeFailure } from '../session-resume-detector';
import { applyTaskStatusFromWorkflow } from '../../workflow/apply-task-status-from-workflow';
import { handleResumeFailureFallbacks } from './fallback-handler';
import { buildShutdownErrorMessage } from './shutdown-error';
import { startExecutionHeartbeat } from './execution-heartbeat';
import { withLlmCallScope, getLlmCallCount } from '../../../utils/llm-call-context';

import {
  prepareContinuation,
  setupContinuationHandlers,
  buildContinuationTask,
  releaseContinuationResources,
} from './continuation-executor-setup';

const logger = createLogger('continuation-executor');

/**
 * Continue conversation (answer to question) - external API entry point.
 * Acquires continuation lock before delegating to the internal implementation.
 *
 * @param ctx - Orchestrator context / オーケストレーターコンテキスト
 * @param executionId - ID of the execution to continue / 継続する実行ID
 * @param response - User's response to the question / 質問へのユーザーの回答
 * @param options - Optional execution options / 任意の実行オプション
 * @returns Agent execution result / エージェント実行結果
 * @throws {Error} When execution not found or already running / 実行が見つからないか既に実行中の場合
 */
export async function executeContinuation(
  ctx: OrchestratorContext,
  executionId: number,
  response: string,
  options: Partial<ExecutionOptions> = {},
): Promise<AgentExecutionResult> {
  if (!ctx.tryAcquireContinuationLock(executionId, 'user_response')) {
    logger.info(
      `[ContinuationExecutor] Skipping continuation for execution ${executionId} - already being processed`,
    );
    return {
      success: false,
      output: '',
      errorMessage: 'This execution is already being processed',
    };
  }

  try {
    const execution = await ctx.prisma.agentExecution.findUnique({
      where: { id: executionId },
      include: { session: { include: { config: { include: { task: true } } } } },
    });

    if (!execution) {
      throw new Error(`Execution not found: ${executionId}`);
    }

    if (execution.status === 'running') {
      logger.info(`[ContinuationExecutor] Execution ${executionId} is already running, skipping`);
      return { success: false, output: '', errorMessage: 'Execution is already running' };
    }

    if (execution.status !== 'waiting_for_input') {
      logger.info(
        `[ContinuationExecutor] Execution ${executionId} is not waiting for input (status: ${execution.status})`,
      );
      return {
        success: false,
        output: '',
        errorMessage: `Execution is not waiting for input: ${execution.status}`,
      };
    }

    ctx.cancelQuestionTimeout(executionId);
    return await executeContinuationInternal(ctx, executionId, response, options);
  } catch (error) {
    throw error;
  } finally {
    ctx.releaseContinuationLock(executionId);
  }
}

/**
 * Continue conversation - when lock is already acquired by the caller.
 *
 * @param ctx - Orchestrator context / オーケストレーターコンテキスト
 * @param executionId - ID of the execution to continue / 継続する実行ID
 * @param response - User's response to the question / 質問へのユーザーの回答
 * @param options - Optional execution options / 任意の実行オプション
 * @returns Agent execution result / エージェント実行結果
 */
export async function executeContinuationWithLock(
  ctx: OrchestratorContext,
  executionId: number,
  response: string,
  options: Partial<ExecutionOptions> = {},
): Promise<AgentExecutionResult> {
  try {
    return await executeContinuationInternal(ctx, executionId, response, options);
  } finally {
    ctx.releaseContinuationLock(executionId);
  }
}

/**
 * Internal continuation implementation shared by executeContinuation,
 * executeContinuationWithLock, and timeout auto-continue.
 *
 * @param ctx - Orchestrator context / オーケストレーターコンテキスト
 * @param executionId - ID of the execution to continue / 継続する実行ID
 * @param response - Response string sent as the next agent message / 次のエージェントメッセージとして送る応答文字列
 * @param options - Optional execution options / 任意の実行オプション
 * @returns Agent execution result / エージェント実行結果
 * @throws {Error} When execution not found / 実行が見つからない場合
 */
export async function executeContinuationInternal(
  ctx: OrchestratorContext,
  executionId: number,
  response: string,
  options: Partial<ExecutionOptions> = {},
): Promise<AgentExecutionResult> {
  const prepared = await prepareContinuation(ctx, executionId, response, options);
  const { execution, task, agentConfig, agent, taskId, fileLogger, state, agentInfo } = prepared;
  const claudeSessionId = execution.claudeSessionId;
  ctx.activeExecutions.set(execution.id, state);
  ctx.activeAgents.set(execution.id, agentInfo);

  // Everything after registration is covered: a throw outside this block would
  // leave the run counted as active until the next restart, which it blocks.
  // A failure before the agent starts leaves the row and task status untouched,
  // so the pending question can simply be answered again.
  let logManager: LogChunkManager | undefined;
  try {
    if (ctx.isShuttingDown) {
      const shutdownMsg = buildShutdownErrorMessage('continue execution');
      fileLogger.logWarn(shutdownMsg);
      throw new Error(shutdownMsg);
    }

    const handlerLogs = await setupContinuationHandlers(ctx, prepared, options.onOutput, (m) => {
      logManager = m;
    });

    const continueMessage = `\n[継続] ユーザーからの回答を受け取りました。実行を継続します...\n`;
    state.output += continueMessage;

    await ctx.prisma.agentExecution.update({
      where: { id: execution.id },
      data: {
        status: 'running',
        question: null,
        questionType: null,
        questionDetails: null,
        output: state.output,
      },
    });
    // Awaited so the stretch (without the wait for the answer) is recorded before any result is saved.
    await startExecutionHeartbeat(ctx.prisma, execution.id, { resumed: true });

    try {
      const agentTask = buildContinuationTask(taskId, task, response);

      let result = await withLlmCallScope(async () => {
        let r = await agent.execute(agentTask);

        // Fallback on --resume failure
        if (isSessionResumeFailure(r, claudeSessionId)) {
          r = await handleResumeFailureFallbacks(
            ctx,
            agent,
            agentConfig,
            agentTask,
            agentInfo,
            execution,
            state,
            fileLogger,
            handlerLogs,
            taskId,
            claudeSessionId!,
          );
        }

        // Merge Tier 2 (ALS sendAIMessage calls) into Tier 1 (CLI num_turns)
        const alsCount = getLlmCallCount();
        if (alsCount > 0) {
          r = { ...r, llmCallCount: (r.llmCallCount ?? 0) + alsCount };
        }
        return r;
      });

      await saveExecutionResult(
        ctx.prisma,
        execution.id,
        execution.sessionId,
        state,
        result,
        fileLogger,
        {
          artifacts: execution.artifacts,
          tokensUsed: execution.tokensUsed,
          executionTimeMs: execution.executionTimeMs,
          claudeSessionId: execution.claudeSessionId,
          cpuTimeMs: execution.cpuTimeMs,
          peakRssKb: execution.peakRssKb,
        },
      );
      emitResultEvent(result, execution.id, execution.sessionId, taskId, (event) =>
        ctx.emitEvent(event),
      );

      // NOTE: This is the gap that let a task's execution log read "completed"
      // while Task.status/workflowStatus silently sat stale — every OTHER
      // launch path (execute-route → execute-post-handler, continue-route →
      // continue-post-handler) runs an equivalent epilogue after the CLI exits;
      // this question-answer continuation path previously only called
      // saveExecutionResult (AgentExecution row only) and returned. Skip when
      // the agent asked ANOTHER question — the workflow is still paused, not
      // finished.
      if (!result.waitingForInput) {
        await applyTaskStatusFromWorkflow(ctx.prisma, taskId, '[ContinuationExecutor]', {
          sessionMode: execution.session.mode,
        });
      }

      return result;
    } catch (error) {
      await handleExecutionError(
        ctx.prisma,
        execution.id,
        execution.sessionId,
        taskId,
        state,
        error,
        fileLogger,
        (event) => ctx.emitEvent(event),
        'Continuation',
      );
      // Mirrors continue-post-handler.ts's handleContinueError: an uncaught
      // continuation failure must not leave the task stuck showing
      // 'in-progress' with no execution actually running.
      await ctx.prisma.task
        .update({ where: { id: taskId }, data: { status: 'todo' } })
        .catch((e: unknown) =>
          logger.error(
            { err: e },
            `[ContinuationExecutor] Failed to reset task ${taskId} to todo after error`,
          ),
        );
      throw error;
    }
  } finally {
    await releaseContinuationResources(ctx, execution.id, agentInfo, fileLogger, logManager);
  }
}

// Re-export timeout handler for backward compatibility
export { handleQuestionTimeout } from './timeout-handler';
