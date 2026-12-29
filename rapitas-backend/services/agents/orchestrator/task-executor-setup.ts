/**
 * TaskExecutorSetup
 *
 * Prepares a new execution (record, registration, loggers, handlers, prompt context)
 * and releases what it registered. Does not run the agent or persist its result.
 */
import { agentFactory } from '../agent-factory';
import type { AgentConfigInput } from '../agent-factory';
import type { AgentTask, BaseAgent } from '../base-agent';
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
import { startExecutionHeartbeat, stopExecutionHeartbeat } from './execution-heartbeat';
import { EXECUTION_OWNER_ID } from '../execution-owner';
import { buildTaskRAGContext } from '../../memory/rag/context-builder';
import { settleUnfinishedExecution } from './unfinished-execution-settlement';
import { NOT_REVIEW_COST_ROW } from '../review-cost-rows';
import { readSessionWorkspace } from '../../tenancy/child-workspace-extension';

const logger = createLogger('task-executor');

/** Resources one execution holds in memory; optional ones may not exist yet. */
interface ReleasableResources {
  executionId: number;
  fileLogger?: ExecutionFileLogger;
  cleanupLogs?: () => unknown;
  agentIds: Iterable<string>;
}

/**
 * Release everything a new execution registered. Never throws, so it is safe in a finally.
 *
 * @param ctx - Orchestrator context / オーケストレーターコンテキスト
 * @param resources - Resources to release / 解放対象
 */
export async function releaseExecutionResources(
  ctx: OrchestratorContext,
  { executionId, fileLogger, cleanupLogs, agentIds }: ReleasableResources,
): Promise<void> {
  // Each step is isolated: a failing cleanup must not leave the Map entries behind,
  // which would keep the restart wait counting a run that no longer exists.
  const step = async (name: string, run: () => unknown) => {
    try {
      await run();
    } catch (err) {
      logger.warn({ err, executionId, step: name }, '[TaskExecutor] Release step failed');
    }
  };
  await step('heartbeat', () => stopExecutionHeartbeat(executionId));
  await step('logCleanup', () => cleanupLogs?.());
  // NOTE: Flush before the Map removal so a restart cannot cut off the log.
  await step('flush', () => fileLogger?.flush());
  ctx.activeExecutions.delete(executionId);
  ctx.activeAgents.delete(executionId);
  for (const agentId of agentIds) {
    await step('removeAgent', () => agentFactory.removeAgent(agentId));
  }
}

/** Execution setup result containing all initialized resources */
export interface ExecutionSetup {
  execution: { id: number };
  state: ExecutionState;
  agentInfo: ActiveAgentInfo;
  fileLogger: ExecutionFileLogger;
  logManager: LogChunkManager;
}

/**
 * Create execution record, state, and logger resources.
 */
export async function createExecutionResources(
  ctx: OrchestratorContext,
  agent: BaseAgent,
  agentConfig: AgentConfigInput,
  resolvedAgentConfigId: number | undefined,
  task: AgentTask,
  options: ExecutionOptions,
): Promise<ExecutionSetup> {
  const execution = await ctx.prisma.agentExecution.create({
    data: {
      sessionId: options.sessionId,
      ...(await readSessionWorkspace(ctx.prisma, options.sessionId)),
      agentConfigId: resolvedAgentConfigId,
      command: task.description || task.title,
      status: 'pending',
      // Lease from birth: a row is never observable without an owner and a
      // fresh heartbeat, so the dead-lease sweeper needs no createdAt grace.
      ownerId: EXECUTION_OWNER_ID,
      heartbeatAt: new Date(),
    },
  });
  startExecutionHeartbeat(ctx.prisma, execution.id);

  // The caller's finally does not exist yet, so a failure from here on releases here.
  let fileLogger: ExecutionFileLogger | undefined;
  try {
    // Claim the decisions that produced this run. The router picks the model
    // before this row exists, so recordDecision writes no executionId and the
    // consistency checker — which joins on it — discarded every trace on sight
    // (measured: 479/479 skipped as 「実行IDが未記録のため評価対象外」). Best-effort:
    // observability must never be able to fail a dispatch.
    void import('../../observability/decision-trace/execution-linker')
      .then(({ linkPendingDecisions }) => linkPendingDecisions(options.taskId, execution.id))
      .catch(() => {});

    const state: ExecutionState = {
      executionId: execution.id,
      sessionId: options.sessionId,
      agentId: agent.id,
      taskId: options.taskId,
      status: 'idle',
      startedAt: new Date(),
      output: '',
    };
    ctx.activeExecutions.set(execution.id, state);

    fileLogger = new ExecutionFileLogger(
      execution.id,
      options.sessionId,
      options.taskId,
      task.title,
      agentConfig.type,
      agentConfig.name,
      agentConfig.modelId,
    );

    fileLogger.logExecutionStart(task.description || task.title, {
      workingDirectory: options.workingDirectory,
      timeout: options.timeout,
      requireApproval: options.requireApproval,
      agentConfigId: options.agentConfigId,
      hasAnalysisInfo: !!options.analysisInfo,
    });

    const agentInfo: ActiveAgentInfo = {
      agent,
      executionId: execution.id,
      sessionId: options.sessionId,
      taskId: options.taskId,
      state,
      lastOutput: '',
      lastSavedAt: new Date(),
      fileLogger,
    };
    ctx.activeAgents.set(execution.id, agentInfo);

    const logManager = createLogChunkManager({
      prisma: ctx.prisma,
      executionId: execution.id,
      initialSequenceNumber: 0,
    });

    return { execution, state, agentInfo, fileLogger, logManager };
  } catch (error) {
    await settleUnfinishedExecution(ctx, execution.id, error);
    await releaseExecutionResources(ctx, {
      executionId: execution.id,
      fileLogger,
      agentIds: [agent.id],
    });
    throw error;
  }
}

/**
 * Setup event handlers for agent output and question detection.
 */
export function setupAgentHandlers(
  ctx: OrchestratorContext,
  agent: BaseAgent,
  setup: ExecutionSetup,
  options: ExecutionOptions,
): void {
  const { execution, state, agentInfo, fileLogger, logManager } = setup;

  setupQuestionDetectedHandler(agent, {
    prisma: ctx.prisma,
    executionId: execution.id,
    sessionId: options.sessionId,
    taskId: options.taskId,
    state,
    fileLogger,
    emitEvent: (event) => ctx.emitEvent(event),
    startQuestionTimeout: (eid, tid, qk) => ctx.startQuestionTimeout(eid, tid, qk),
    getQuestionTimeoutInfo: (eid) => ctx.getQuestionTimeoutInfo(eid),
  });

  setupOutputHandler(
    agent,
    {
      prisma: ctx.prisma,
      executionId: execution.id,
      sessionId: options.sessionId,
      taskId: options.taskId,
      state,
      agentInfo,
      fileLogger,
      onOutput: options.onOutput,
      emitEvent: (event) => ctx.emitEvent(event),
    },
    logManager,
  );
}

/**
 * Load previous execution output for continuation mode.
 */
export async function loadPreviousOutput(
  ctx: OrchestratorContext,
  executionId: number,
  options: ExecutionOptions,
): Promise<string> {
  if (!options.continueFromPrevious || !options.sessionId) {
    return '';
  }

  try {
    const previousExecution = await ctx.prisma.agentExecution.findFirst({
      where: { ...NOT_REVIEW_COST_ROW, sessionId: options.sessionId, id: { not: executionId } },
      orderBy: { createdAt: 'desc' },
      select: { output: true },
    });

    if (previousExecution?.output) {
      logger.info(
        `[TaskExecutor] Previous execution output loaded for continuation (${previousExecution.output.length} chars)`,
      );
      return previousExecution.output;
    }
  } catch (error) {
    logger.error({ err: error }, '[TaskExecutor] Failed to load previous execution output');
  }

  return '';
}

/**
 * Build task with RAG context and analysis info.
 */
export async function buildTaskWithContext(
  task: AgentTask,
  options: ExecutionOptions,
): Promise<AgentTask> {
  let ragContext = '';
  try {
    ragContext = await buildTaskRAGContext({
      title: task.title,
      description: task.description,
      themeId: task.themeId,
    });
  } catch (err) {
    logger.debug({ err }, '[TaskExecutor] RAG context build failed, continuing without');
  }

  // Tell the agent which useful CLIs are installed on PATH (rg, jq, gh, …) so it
  // prefers them. The agent already has shell access; this only adds awareness.
  let cliContext = '';
  try {
    const { getAgentCliContext } = await import('../cli-availability');
    cliContext = await getAgentCliContext();
  } catch (err) {
    logger.debug({ err }, '[TaskExecutor] CLI availability context build failed, continuing');
  }

  const extraContext = [ragContext, cliContext].filter(Boolean).join('\n\n');

  const taskWithAnalysis: AgentTask = {
    ...task,
    analysisInfo: options.analysisInfo,
    ...(extraContext ? { description: `${task.description ?? ''}\n\n${extraContext}` } : {}),
    investigationMode: options.investigationMode ?? task.investigationMode,
    investigationOutputType: options.investigationOutputType ?? task.investigationOutputType,
    outputLastMessageFile: options.outputLastMessageFile ?? task.outputLastMessageFile,
  };

  if (options.analysisInfo) {
    logger.info(`[TaskExecutor] AI task analysis enabled`);
    logger.info(
      `[TaskExecutor] Analysis summary: ${options.analysisInfo.summary?.substring(0, 100)}`,
    );
    logger.info(`[TaskExecutor] Subtasks count: ${options.analysisInfo.subtasks?.length || 0}`);
  } else {
    logger.info(`[TaskExecutor] AI task analysis not provided`);
  }

  return taskWithAnalysis;
}
