/**
 * session-cost-sweep-stop
 *
 * Makes the session sweep's comparison reads refuse to start once it has been
 * stopped. Not responsible for the sweep itself (session-cost-sweep.ts).
 */
import type { SessionTotalsDb } from './session-cost-totals';

/** Thrown by a read that was refused because the sweep had stopped. */
export class SweepStopped extends Error {}

/**
 * `db` whose comparison reads refuse to start once `signal` has aborted.
 *
 * @param db - Prisma client (or a structural fake) / Prisma クライアント
 * @param signal - Stop of the sweep / 走査の停止
 * @returns The guarded reads / 停止後は読まない DB
 */
export function stopAwareReads(db: SessionTotalsDb, signal: AbortSignal): SessionTotalsDb {
  const guard = () => {
    if (signal.aborted) throw new SweepStopped('session sweep stopped');
  };
  return {
    ...db,
    agentExecution: {
      findMany: async (args) => {
        guard();
        return db.agentExecution.findMany(args);
      },
    },
    agentAction: {
      findMany: async (args) => {
        guard();
        return db.agentAction.findMany(args);
      },
    },
  };
}
