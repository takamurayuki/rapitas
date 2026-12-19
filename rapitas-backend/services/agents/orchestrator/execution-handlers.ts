/**
 * Execution Handlers
 *
 * Question detection and output handler setup for agent execution.
 */
import type { BaseAgent } from '../base-agent';
import { DEFAULT_QUESTION_TIMEOUT_SECONDS } from '../question-detection';
import type { QuestionHandlerContext, OutputHandlerContext } from './execution-helpers-types';
import { toJsonString } from './execution-helpers-types';
import type { LogChunkManager } from './log-chunk-manager';
import { extractIdeaMarkers } from './idea-extractor';
import { getOutputWriter } from './output-persistence';
import { attachToolUsageRecording } from './tool-usage-recorder';
import { createLogger } from '../../../config/logger';
import { getOperationStore } from '../../workflow/plan-deviation/operation-store';
import { attachWorktreeChangeRecording } from '../../workflow/plan-deviation/worktree-changes';
import { getTurnProfileStore } from '../../workflow/execution-turn-profile';

const logger = createLogger('execution-handlers');

/**
 * Set up the question detection handler on an agent.
 */
export function setupQuestionDetectedHandler(agent: BaseAgent, ctx: QuestionHandlerContext): void {
  agent.setQuestionDetectedHandler(async (info) => {
    logger.info(`[ExecutionHandlers] Question detected during streaming!`);
    logger.info(`[ExecutionHandlers] Question: ${info.question.substring(0, 100)}`);
    logger.info(`[ExecutionHandlers] Question type: ${info.questionType}`);
    logger.info(`[ExecutionHandlers] Claude Session ID: ${info.claudeSessionId || '(なし)'}`);
    ctx.fileLogger.logQuestionDetected(info.question, info.questionType, info.claudeSessionId);

    try {
      await ctx.prisma.agentExecution.update({
        where: { id: ctx.executionId },
        data: {
          status: 'waiting_for_input',
          question: info.question || null,
          questionType: info.questionType || null,
          questionDetails: toJsonString(info.questionDetails),
          claudeSessionId: info.claudeSessionId || ctx.existingClaudeSessionId || null,
        },
      });
      logger.info(
        `[ExecutionHandlers] DB updated to waiting_for_input for execution ${ctx.executionId}`,
      );

      ctx.state.status = 'waiting_for_input';

      ctx.startQuestionTimeout(ctx.executionId, ctx.taskId, info.questionKey);

      const timeoutInfo = ctx.getQuestionTimeoutInfo(ctx.executionId);

      ctx.emitEvent({
        type: 'execution_output',
        executionId: ctx.executionId,
        sessionId: ctx.sessionId,
        taskId: ctx.taskId,
        data: {
          output: `\n[質問] ${info.question}\n`,
          waitingForInput: true,
          question: info.question,
          questionType: info.questionType,
          questionDetails: info.questionDetails,
          questionKey: info.questionKey,
          questionTimeoutSeconds: timeoutInfo?.remainingSeconds || DEFAULT_QUESTION_TIMEOUT_SECONDS,
          questionTimeoutDeadline: timeoutInfo?.deadline?.toISOString(),
        },
        timestamp: new Date(),
      });
    } catch (error) {
      logger.error({ err: error }, `[ExecutionHandlers] Failed to update DB on question detection`);
    }
  });
}

/**
 * Set up the output handler on an agent.
 */
export function setupOutputHandler(
  agent: BaseAgent,
  ctx: OutputHandlerContext,
  logManager: LogChunkManager,
): void {
  const persistOutput = getOutputWriter(ctx, logManager);

  // Plan-deviation timeline (task 1218): record each tool call under this
  // execution. The tool line was emitted just before, so the last queued log
  // chunk is the one that announced it. Failures must never affect execution.
  try {
    agent.setToolUseHandler((toolName, input) => {
      try {
        getOperationStore().recordToolUse(
          ctx.executionId,
          toolName,
          input,
          logManager.lastQueuedSequence(),
        );
      } catch (e) {
        logger.warn({ err: e }, 'Failed to record plan-deviation operation');
      }
      // Every call, read-only ones included, for turn and re-read counts (task
      // 1709). Separate try: neither recorder may silence the other.
      try {
        getTurnProfileStore().recordToolCall(ctx.executionId, toolName, input);
      } catch (e) {
        logger.warn({ err: e }, 'Failed to record tool call for the turn profile');
      }
    });
  } catch (e) {
    logger.warn({ err: e }, 'Agent does not support tool-use recording');
  }

  // Scripts inside Bash rewrite files without a tool record (task 1624), so the
  // worktree diff of the run is recorded as well.
  try {
    attachWorktreeChangeRecording(agent, ctx, logManager);
  } catch (e) {
    logger.warn({ err: e }, 'Failed to set up worktree change recording');
  }

  // Size of each tool result per tool name (task 2072); measurement only.
  try {
    attachToolUsageRecording(agent, ctx, logManager);
  } catch (e) {
    logger.warn({ err: e }, 'Failed to set up tool usage recording');
  }

  agent.setOutputHandler(async (output, isError) => {
    try {
      ctx.state.output += output;

      ctx.fileLogger.logOutput(output, isError ?? false);

      ctx.agentInfo.lastOutput = ctx.state.output.slice(-2000);
      ctx.agentInfo.lastSavedAt = new Date();

      logManager.addChunk(output, isError ?? false);

      if (ctx.onOutput) {
        try {
          ctx.onOutput(output, isError);
        } catch (e) {
          logger.error({ err: e }, 'Error in onOutput callback');
        }
      }

      try {
        ctx.emitEvent({
          type: 'execution_output',
          executionId: ctx.executionId,
          sessionId: ctx.sessionId,
          taskId: ctx.taskId,
          data: { output, isError },
          timestamp: new Date(),
        });
      } catch (e) {
        logger.error({ err: e }, 'Error emitting event');
      }

      // Detect [IDEA] markers in agent output and submit to IdeaBox in real-time.
      if (!isError && output.includes('[IDEA]')) {
        extractIdeaMarkers(output, ctx.taskId);
      }

      await persistOutput(isError && output.trim() ? output.slice(-500) : undefined);
    } catch (e) {
      logger.error({ err: e }, 'Critical error in output handler');
    }
  });
}
