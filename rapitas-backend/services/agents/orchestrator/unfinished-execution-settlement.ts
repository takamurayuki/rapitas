/**
 * unfinished-execution-settlement
 *
 * Ends the AgentExecution row of a run whose executor failed before it could
 * record an end itself. The restart gate counts every `running`/`pending` row,
 * so a row left behind holds a restart wait for as long as it stays (2026-12-04:
 * 45 minutes with nothing running). Not responsible for rows whose owner process
 * died — see execution-lease-sweep.ts.
 */
import { createLogger } from '../../../config/logger';
import { createKeyedRetryQueue, type RetryJob } from '../keyed-retry-queue';
import { stopExecutionHeartbeat } from './execution-heartbeat';
import { isShutdownError } from './shutdown-error';
import type { OrchestratorContext } from './types';

const log = createLogger('unfinished-execution-settlement');

// The write that left the row behind was a DB timeout, so this one can fail the same way.
const retries = createKeyedRetryQueue<number>({
  baseMs: 2_000,
  maxMs: 60_000,
  onError: (executionId, err) =>
    log.warn({ err, executionId }, '実行行を終了できませんでした。再試行します'),
});

/**
 * Mark the row failed (or cancelled) unless something else already moved it on.
 * Does nothing during shutdown: startup recovery owns those rows.
 *
 * @param ctx - Orchestrator context / オーケストレーターコンテキスト
 * @param executionId - Row of the failed run / 失敗した実行の行
 * @param error - What ended the run; rethrown by the caller / 実行を終わらせた例外
 */
export async function settleUnfinishedExecution(
  ctx: OrchestratorContext,
  executionId: number,
  error: unknown,
): Promise<void> {
  if (ctx.isShuttingDown || isShutdownError(error)) return;
  // Stopped first so no later beat of this run can pass for a resumed one.
  stopExecutionHeartbeat(executionId);
  const failedAt = new Date();
  const status = (error as Error)?.name === 'ExecutionCancelledError' ? 'cancelled' : 'failed';
  const job: RetryJob = async () => {
    await ctx.prisma.agentExecution.updateMany({
      // A resumed run beats again, so a newer heartbeat means the row is no longer ours.
      where: {
        id: executionId,
        status: { in: ['running', 'pending'] },
        OR: [{ heartbeatAt: null }, { heartbeatAt: { lte: failedAt } }],
      },
      data: {
        status,
        completedAt: failedAt,
        errorMessage: error instanceof Error ? error.message : String(error),
      },
    });
    return false;
  };
  try {
    await job();
  } catch (err) {
    log.warn({ err, executionId }, '実行行を終了できませんでした。再試行します');
    retries.schedule(executionId, job);
  }
}

/** Run the pending retries now (tests). */
export function flushUnfinishedSettlements(): Promise<void> {
  return retries.flush();
}
