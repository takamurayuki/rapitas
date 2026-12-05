/**
 * execution-heartbeat
 *
 * Lease writer for AgentExecution rows: while an execution is live in this
 * process, its heartbeatAt is refreshed on an interval. Dead-run detection
 * then reduces to "heartbeat older than the stale threshold" — no timestamp
 * origin comparisons, no cross-process IPC (see execution-owner.ts).
 * Not responsible for sweeping dead leases — see stale-execution-recovery.ts.
 */
import { createLogger } from '../../../config';
import type { PrismaClientInstance } from './types';
import { EXECUTION_OWNER_ID } from '../execution-owner';
import { createSegmentTracker } from '../execution-segment-store';

const logger = createLogger('execution-heartbeat');

/** Refresh cadence. Must be comfortably below LEASE_STALE_MS. */
export const HEARTBEAT_INTERVAL_MS = 15_000;
/**
 * A running/pending row whose heartbeat is older than this is dead — six
 * missed beats, generous enough for GC pauses and DB hiccups.
 */
export const LEASE_STALE_MS = 90_000;

const timers = new Map<number, NodeJS.Timeout>();

/**
 * Start refreshing the lease for an execution (idempotent per id).
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param executionId - Execution row to keep alive / 対象実行ID
 * @param options - `resumed`: the row is being reused, so a new work stretch starts here / 再開・継続の指定
 * @returns Settles when the first beat is done; never rejects / 最初の beat の完了
 */
export function startExecutionHeartbeat(
  prisma: PrismaClientInstance,
  executionId: number,
  options: { resumed?: boolean } = {},
): Promise<void> {
  if (timers.has(executionId)) {
    if (!options.resumed) return Promise.resolve();
    // A timer left by the previous run would keep beating without cutting the wait out.
    stopExecutionHeartbeat(executionId);
  }
  const segments = createSegmentTracker(prisma, executionId, options);
  let inFlight = false;
  const beat = async () => {
    // Overlapping beats would record the same break twice.
    if (inFlight) return;
    inFlight = true;
    try {
      if (!(await segments.beforeBeat())) return;
      await prisma.agentExecution.update({
        where: { id: executionId },
        data: { heartbeatAt: new Date(), ownerId: EXECUTION_OWNER_ID },
      });
      segments.beatSucceeded();
    } catch (error) {
      // Fail-soft: a missed beat only matters if it persists past the stale
      // threshold, at which point the sweeper interrupting the row is the
      // CORRECT outcome for a process that can no longer reach the DB.
      logger.warn({ err: error, executionId }, 'Heartbeat write failed');
    } finally {
      inFlight = false;
    }
  };
  timers.set(
    executionId,
    setInterval(() => void beat(), HEARTBEAT_INTERVAL_MS),
  );
  return beat(); // establish the lease immediately, not one interval later
}

/**
 * Stop refreshing the lease (idempotent). Call from the execution's finally.
 *
 * @param executionId - Execution row to release / 解放する実行ID
 */
export function stopExecutionHeartbeat(executionId: number): void {
  const timer = timers.get(executionId);
  if (timer) {
    clearInterval(timer);
    timers.delete(executionId);
  }
}
