/**
 * ContinuationExecutorSetup
 *
 * Prepares a continuation run (loggers, in-memory entries, prompt) and releases
 * what it registered. Does not run the agent or change execution/task status.
 */
import { agentFactory } from '../agent-factory';
import type { AgentTask } from '../base-agent';
import { ExecutionFileLogger } from '../execution-file-logger';
import { createLogger } from '../../../config/logger';
import type {
  ExecutionOptions,
  ExecutionState,
  ActiveAgentInfo,
  OrchestratorContext,
} from './types';
import {
  createLogChunkManager,
  setupQuestionDetectedHandler,
  setupOutputHandler,
  type LogChunkManager,
} from './execution-helpers';
import { buildContinuationAgentConfig } from './continuation-agent-config';
import { stopExecutionHeartbeat } from './execution-heartbeat';

const logger = createLogger('continuation-executor');

/**
 * Load the execution and build everything a continuation needs. Registers nothing in ctx.
 *
 * @param ctx - Orchestrator context / オーケストレーターコンテキスト
 * @param executionId - Execution to continue / 継続する実行ID
 * @param response - User's response to the question / ユーザーの回答
 * @param options - Execution options / 実行オプション
 * @returns Execution row, agent, logger, state and agent entry / 継続に使う一式
 * @throws {Error} When execution not found / 実行が見つからない場合
 */
export async function prepareContinuation(
  ctx: OrchestratorContext,
  executionId: number,
  response: string,
  options: Partial<ExecutionOptions>,
) {
  const execution = await ctx.prisma.agentExecution.findUnique({
    where: { id: executionId },
    include: { session: { include: { config: { include: { task: true } } } } },
  });

  if (!execution) {
    throw new Error(`Execution not found: ${executionId}`);
  }

  const task = execution.session.config?.task;
  logger.info(
    `[ContinuationExecutor] Resuming execution with claudeSessionId: ${execution.claudeSessionId}`,
  );

  // Resolve persisted agent config if set
  const dbConfig = execution.agentConfigId
    ? await ctx.prisma.aIAgentConfig.findUnique({ where: { id: execution.agentConfigId } })
    : null;

  const agentConfig = buildContinuationAgentConfig(execution, options, dbConfig);
  const agent = agentFactory.createAgent(agentConfig);
  const taskId = execution.session.config?.taskId || 0;

  const fileLogger = new ExecutionFileLogger(
    execution.id,
    execution.sessionId,
    taskId,
    task?.title || `Task ${taskId}`,
    agentConfig.type,
    agentConfig.name,
    agentConfig.modelId,
  );
  fileLogger.logExecutionStart(`[Continuation] User response: ${response.substring(0, 200)}`, {
    claudeSessionId: execution.claudeSessionId,
    previousStatus: execution.status,
  });
  fileLogger.logQuestionAnswered(response, 'user');

  const state: ExecutionState = {
    executionId: execution.id,
    sessionId: execution.sessionId,
    agentId: agent.id,
    taskId,
    status: 'running',
    startedAt: new Date(),
    output: execution.output || '',
  };
  const agentInfo: ActiveAgentInfo = {
    agent,
    executionId: execution.id,
    sessionId: execution.sessionId,
    taskId,
    state,
    lastOutput: execution.output || '',
    lastSavedAt: new Date(),
    fileLogger,
  };

  return { execution, task, agentConfig, agent, taskId, fileLogger, state, agentInfo };
}

/**
 * Attach the question and output handlers, continuing the existing log sequence.
 *
 * @param ctx - Orchestrator context / オーケストレーターコンテキスト
 * @param prepared - Result of prepareContinuation / prepareContinuation の結果
 * @param onOutput - Output callback / 出力コールバック
 * @param onLogManager - Receives the log manager as soon as it exists / 生成直後に受け取る
 * @returns Log chunk manager / ログ管理
 * @throws {Error} When existing logs cannot be read or a handler fails / 準備に失敗した場合
 */
export async function setupContinuationHandlers(
  ctx: OrchestratorContext,
  prepared: Awaited<ReturnType<typeof prepareContinuation>>,
  onOutput: ExecutionOptions['onOutput'],
  onLogManager: (logManager: LogChunkManager) => void,
): Promise<LogChunkManager> {
  const { execution, agent, taskId, state, fileLogger, agentInfo } = prepared;

  setupQuestionDetectedHandler(agent, {
    prisma: ctx.prisma,
    executionId: execution.id,
    sessionId: execution.sessionId,
    taskId,
    state,
    fileLogger,
    existingClaudeSessionId: execution.claudeSessionId,
    emitEvent: (event) => ctx.emitEvent(event),
    startQuestionTimeout: (eid, tid, qk) => ctx.startQuestionTimeout(eid, tid, qk),
    getQuestionTimeoutInfo: (eid) => ctx.getQuestionTimeoutInfo(eid),
  });

  const existingLogs = await ctx.prisma.agentExecutionLog.findMany({
    where: { executionId: execution.id },
    orderBy: { sequenceNumber: 'desc' },
    take: 1,
  });

  const logManager = createLogChunkManager({
    prisma: ctx.prisma,
    executionId: execution.id,
    initialSequenceNumber: existingLogs.length > 0 ? existingLogs[0].sequenceNumber + 1 : 0,
  });
  // Handed over before the next step can throw, so the caller can stop its interval.
  onLogManager(logManager);

  setupOutputHandler(
    agent,
    {
      prisma: ctx.prisma,
      executionId: execution.id,
      sessionId: execution.sessionId,
      taskId,
      state,
      agentInfo,
      fileLogger,
      onOutput,
      emitEvent: (event) => ctx.emitEvent(event),
    },
    logManager,
  );

  return logManager;
}

/**
 * Build the task handed to the agent when continuing after an answer.
 *
 * @param taskId - Task ID / タスクID
 * @param task - Original task, if known / 元のタスク
 * @param response - User's response to the question / ユーザーの回答
 * @returns Agent task with the continuation prompt / 継続プロンプトを持つタスク
 */
export function buildContinuationTask(
  taskId: number,
  task:
    | { title?: string | null; description?: string | null; workingDirectory?: string | null }
    | null
    | undefined,
  response: string,
): AgentTask {
  // NOTE: Include the original task context so the agent knows to continue the task,
  // not just respond to the answer. Without this, the agent treats the user's answer
  // as the entire task and may immediately complete.
  const continuationPrompt = [
    `# 質問への回答を受け取りました。元のタスクの実行を継続してください。`,
    ``,
    `## 元のタスク`,
    `タイトル: ${task?.title || `Task ${taskId}`}`,
    task?.description ? `説明: ${task.description.slice(0, 500)}` : '',
    ``,
    `## ユーザーからの回答`,
    response,
    ``,
    `## 指示`,
    `上記の回答を踏まえて、元のタスクの実行を継続してください。`,
    `回答の確認だけで完了せず、タスク本来の作業を最後まで実行してください。`,
  ]
    .filter(Boolean)
    .join('\n');

  return {
    id: taskId,
    title: task?.title || `Task ${taskId}`,
    description: continuationPrompt,
    workingDirectory: task?.workingDirectory || undefined,
  };
}

/**
 * Release everything a continuation registered. Never throws, so it is safe in a finally.
 *
 * @param ctx - Orchestrator context / オーケストレーターコンテキスト
 * @param executionId - Execution to release / 解放する実行ID
 * @param agentInfo - Entry whose current agent is removed / 現在のエージェントを持つ登録
 * @param fileLogger - Logger to flush / flush するロガー
 * @param logManager - Log manager, if it was created / 作成済みならログ管理
 */
export async function releaseContinuationResources(
  ctx: OrchestratorContext,
  executionId: number,
  agentInfo: ActiveAgentInfo,
  fileLogger: ExecutionFileLogger,
  logManager: LogChunkManager | undefined,
): Promise<void> {
  // Each step is isolated: a failing cleanup must not leave the Map entries behind.
  const step = async (name: string, run: () => unknown) => {
    try {
      await run();
    } catch (err) {
      logger.warn({ err, executionId, step: name }, '[ContinuationExecutor] Release step failed');
    }
  };
  // A superseding run (a resume of the same row) owns the timer once it has replaced this state.
  const registered = ctx.activeExecutions.get(executionId);
  if (!registered || registered === agentInfo.state) {
    await step('heartbeat', () => stopExecutionHeartbeat(executionId));
  }
  await step('logCleanup', () => logManager?.cleanup());
  await step('flush', () => fileLogger.flush());
  ctx.activeExecutions.delete(executionId);
  ctx.activeAgents.delete(executionId);
  // NOTE: Remove agentInfo.agent (not the original local agent), because
  // handleResumeFailureFallbacks swaps agentInfo.agent to a new instance on
  // --resume failure. Removing the original left every post-fallback agent
  // registered in AgentFactory forever (fallback-handler.ts only removes the
  // *previous* agent in its chain, never the final one it returns).
  await step('removeAgent', () => agentFactory.removeAgent(agentInfo.agent.id));
}
