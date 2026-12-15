/**
 * TaskExecutorCompletion
 *
 * Post-run handling for new executions: fallback time merge, memory events and
 * task auto-completion. Does not run agents or release execution resources.
 */
import type { AgentExecutionResult } from '../base-agent';
import { createLogger } from '../../../config/logger';
import type { ExecutionOptions, OrchestratorContext } from './types';
import { appendEvent } from '../../memory/timeline';
import { memoryTaskQueue } from '../../memory';

const logger = createLogger('task-executor');

/**
 * Merge the primary agent's CLI segment time into a fallback result.
 *
 * Adopting a fallback result wholesale used to discard the failed primary
 * agent's executionTimeMs, under-recording active time (task #560). Time is
 * the only field merged — every other field must reflect the fallback run.
 *
 * @param primary - Result of the failed primary agent run. / 失敗した一次実行の結果
 * @param fallback - Result of the fallback agent run. / フォールバック実行の結果
 * @returns Fallback result with both segments' executionTimeMs summed. / 両セグメント合算済みの結果
 */
export function mergeFallbackSegmentTime(
  primary: AgentExecutionResult,
  fallback: AgentExecutionResult,
): AgentExecutionResult {
  const primaryMs = primary.executionTimeMs ?? 0;
  if (primaryMs <= 0) return fallback;
  return { ...fallback, executionTimeMs: (fallback.executionTimeMs ?? 0) + primaryMs };
}

/**
 * Handle successful execution - memory system and auto-complete.
 */
export function handleExecutionSuccess(
  ctx: OrchestratorContext,
  execution: { id: number },
  result: AgentExecutionResult,
  agentType: string,
  options: ExecutionOptions,
): void {
  const { investigationMode, autoCompleteTask, taskId } = options;

  // Memory system: timeline event + distillation
  if (result.success && investigationMode) {
    logger.info(
      { executionId: execution.id, taskId },
      '[TaskExecutor] Investigation mode: deferring agent_execution_completed timeline event to post-handler',
    );
  } else {
    const eventType = result.success ? 'agent_execution_completed' : 'agent_execution_failed';
    appendEvent({
      eventType,
      actorType: 'agent',
      actorId: agentType,
      payload: { executionId: execution.id, taskId, success: result.success },
      correlationId: `execution_${execution.id}`,
    }).catch((err) => logger.debug({ err }, '[TaskExecutor] Timeline event failed'));
  }

  if (!result.success) return;

  // Enqueue distillation
  memoryTaskQueue.enqueue('distill', { executionId: execution.id }, 1).catch((err) => {
    logger.debug({ err }, '[TaskExecutor] Distillation enqueue failed');
  });

  // Auto-complete task
  const shouldAutoComplete = autoCompleteTask !== false && taskId && !result.waitingForInput;
  if (shouldAutoComplete) {
    autoCompleteTaskDurable(ctx.prisma, taskId, execution.id).catch((err) => {
      logger.error(
        { err, taskId, executionId: execution.id },
        '[TaskExecutor] Unexpected error in auto-complete retry helper',
      );
    });
  }
}

/**
 * Marks a task `done` after a successful agent run, retrying once on failure
 * and escalating via Notification if the write still doesn't land.
 *
 * A bare `.catch(() => log.warn(...))` on this write used to leave a
 * genuinely-successful task stuck at its prior (non-terminal) status forever
 * on a transient DB error, with only a warn-level log nobody would see.
 *
 * @param prisma - Orchestrator's Prisma client / オーケストレーターのPrismaクライアント
 * @param taskId - Task to mark done / 完了にするタスク
 * @param executionId - Execution that produced the success, for log context / ログ用の実行ID
 */
export async function autoCompleteTaskDurable(
  prisma: OrchestratorContext['prisma'],
  taskId: number,
  executionId: number,
): Promise<void> {
  const attempt = () =>
    prisma.task
      .update({ where: { id: taskId }, data: { status: 'done', completedAt: new Date() } })
      .then(() => true)
      .catch(() => false);

  if (await attempt()) {
    logger.info(
      { taskId, executionId },
      '[TaskExecutor] Task auto-completed on successful agent execution',
    );
    return;
  }

  logger.warn(
    { taskId, executionId },
    '[TaskExecutor] Failed to auto-complete task — retrying once',
  );
  if (await attempt()) {
    logger.info({ taskId, executionId }, '[TaskExecutor] Task auto-completed on retry');
    return;
  }

  logger.error(
    { taskId, executionId },
    '[TaskExecutor] Failed to auto-complete task twice — task may remain stuck; notifying',
  );
  // Dynamic import mirrors the pre-existing durable-blocked-write pattern
  // (avoids an orchestrator -> routes/services import cycle) — best-effort,
  // must never throw.
  import('../../communication/notification-service')
    .then(({ createNotification }) =>
      createNotification({
        type: 'system',
        title: 'タスク自動完了の記録に失敗',
        message: `タスク #${taskId} はエージェントの実行に成功しましたが、完了状態への更新に失敗しました。手動で確認してください。`,
        link: `/tasks?taskId=${taskId}`,
        metadata: { taskId, executionId, reason: 'auto_complete_write_failed' },
      }),
    )
    .catch(() => {});
}
