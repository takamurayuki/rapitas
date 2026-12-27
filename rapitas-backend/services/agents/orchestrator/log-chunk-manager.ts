/**
 * Log Chunk Manager
 *
 * Batched log persistence for agent execution output.
 */
import type { LogManagerContext } from './execution-helpers-types';
import { createLogger } from '../../../config/logger';
import { readExecutionWorkspace } from '../../tenancy/child-workspace-extension';

const logger = createLogger('log-chunk-manager');

const LOG_BATCH_INTERVAL = 500;
const FINAL_SAVE_ATTEMPTS = 3;

interface PendingRow {
  sequenceNumber: number;
  chunk: string;
  isError: boolean;
  timestamp: Date;
}

/**
 * Create a log chunk manager for batched log persistence.
 */
export function createLogChunkManager(ctx: LogManagerContext) {
  let nextSequence = ctx.initialSequenceNumber;
  let pending: PendingRow[] = [];
  let writing: Promise<void> | undefined;
  const cleanupHandlers: Array<() => Promise<void>> = [];
  const registerCleanup = (handler: () => Promise<void>) => cleanupHandlers.push(handler);
  // Run after the last flush, for rows that must not depend on the queue.
  const finalizers: Array<() => Promise<void>> = [];
  const registerFinalizer = (finalizer: () => Promise<void>) => finalizers.push(finalizer);

  // A successful read ({} included) is kept; a failed one is retried on the next write.
  let owner: { workspaceId?: number } | undefined;

  const writeBatch = async () => {
    const batch = pending;
    pending = [];
    try {
      // NOTE: The agent worker's client has no extensions, so rows are stamped here.
      // Awaited only when there is something to read, so other writes start at once.
      if (!owner && typeof ctx.prisma.agentExecution?.findFirst === 'function') {
        owner = (await readExecutionWorkspace(ctx.prisma, ctx.executionId)) ?? undefined;
      }
      await ctx.prisma.agentExecutionLog.createMany({
        data: batch.map((row) => ({
          ...owner,
          executionId: ctx.executionId,
          logChunk: row.chunk,
          logType: row.isError ? 'stderr' : 'stdout',
          sequenceNumber: row.sequenceNumber,
          timestamp: row.timestamp,
        })),
      });
    } catch (e) {
      logger.error({ err: e }, 'Failed to save log chunks');
      pending = [...batch, ...pending];
    }
  };

  // While a write is running, callers share it instead of starting another, so the
  // interval timer cannot stack retries right after a failure.
  const flushLogChunks = (): Promise<void> => {
    if (!writing && pending.length > 0) {
      writing = writeBatch().finally(() => {
        writing = undefined;
      });
    }
    return writing ?? Promise.resolve();
  };

  const logFlushInterval = setInterval(flushLogChunks, LOG_BATCH_INTERVAL);

  // NOTE: Numbered here rather than at write time, so a re-sent row keeps the number
  // that lastQueuedSequence() already handed out.
  const addChunk = (chunk: string, isError: boolean) => {
    pending.push({ sequenceNumber: nextSequence++, chunk, isError, timestamp: new Date() });
  };

  // Sequence number of the most recently queued chunk.
  const lastQueuedSequence = () => nextSequence - 1;

  // Attempts are counted whether or not they succeed, so this ends even while
  // output keeps arriving.
  const saveRemaining = async () => {
    await writing;
    for (let i = 0; i < FINAL_SAVE_ATTEMPTS && pending.length > 0; i++) await flushLogChunks();
    if (pending.length === 0) return;
    logger.error(
      { executionId: ctx.executionId, unsavedCount: pending.length },
      'Gave up saving log chunks',
    );
    pending = [];
  };

  // Shared by concurrent cleanup calls: the second one would otherwise see an empty
  // queue while the first is still writing, and resolve before the rows are stored.
  let saving: Promise<void> | undefined;
  const saveRemainingOnce = () =>
    (saving ??= saveRemaining().finally(() => {
      saving = undefined;
    }));

  /**
   * Stop the timer, save the queued rows (at most three attempts, then they are
   * dropped and counted in the error log) and run the finalizers.
   *
   * @throws {unknown} When a registered cleanup handler or finalizer fails; a failed
   *   log write alone does not reject. / 後処理が失敗した場合(ログ書き込みの失敗では投げない)
   */
  const cleanup = async () => {
    clearInterval(logFlushInterval);
    // NOTE: Settle every handler before going on. Promise.all gave up at the first
    // rejection, which skipped the finalizers and lost their rows (task 2072).
    const settled = await Promise.allSettled(cleanupHandlers.map(async (handler) => handler()));
    try {
      // NOTE: Saved before a handler failure is rethrown; throwing first lost the rows.
      await saveRemainingOnce();
      const failed = settled.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      await Promise.all(finalizers.map((finalizer) => finalizer()));
    }
  };

  return {
    addChunk,
    cleanup,
    flushLogChunks,
    registerCleanup,
    registerFinalizer,
    lastQueuedSequence,
  };
}

export type LogChunkManager = ReturnType<typeof createLogChunkManager>;
