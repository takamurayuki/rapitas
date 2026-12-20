/**
 * viewpoint-shadow-ledger
 *
 * The stored side of the viewpoint shadow: the daily run slots (one reservation
 * row per run, counted whatever happens afterwards) and the per-seat records.
 * Not responsible for running seats or for reading records back.
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../../../config/logger';
import { appendEvent } from '../../../memory/timeline';
import {
  VIEWPOINT_RESERVATION_ACTOR,
  VIEWPOINT_SHADOW_EVENT,
  type ViewpointShadowRecord,
} from './viewpoint-shadow-types';

const log = createLogger('verification:viewpoint-shadow');

const midnightOf = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate());

/** Reservations of this process run one at a time. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Take one run from today's cap. The slot row is stored before any seat runs and
 * never given back, so a failed, unrecorded or pre-restart run still counts.
 *
 * @param args.cap - Runs allowed per local day / 1日の上限
 * @param args.clock - Current time, read on every attempt / 現在時刻
 * @returns True when the run may start / 始めてよければ true
 * @throws {Error} When the slot cannot be read or stored / 予約できない場合
 */
export function reserveViewpointRun(args: {
  cap: number;
  taskId: number;
  diffFingerprint: string;
  clock?: () => Date;
}): Promise<boolean> {
  const { cap, clock = () => new Date(), ...run } = args;
  if (cap <= 0) return Promise.resolve(false);
  const take = async (): Promise<boolean> => {
    const { prisma } = await import('../../../../config/database');
    const { withReservationTransaction } = await import('../../../workflow/repair-queue-acquire');
    const taken = await withReservationTransaction(prisma, async (tx) => {
      const now = clock();
      const from = midnightOf(now);
      const to = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1);
      const used = await tx.timelineEvent.count({
        where: {
          eventType: VIEWPOINT_SHADOW_EVENT,
          actorId: VIEWPOINT_RESERVATION_ACTOR,
          createdAt: { gte: from, lt: to },
        },
      });
      if (used >= cap) return null;
      await tx.timelineEvent.create({
        data: {
          eventType: VIEWPOINT_SHADOW_EVENT,
          actorType: 'system',
          actorId: VIEWPOINT_RESERVATION_ACTOR,
          payload: JSON.stringify({ kind: 'reservation', reservationId: randomUUID(), ...run }),
          correlationId: `task-${run.taskId}`,
          createdAt: now,
        },
      });
      return from.getTime();
    });
    // Committed after midnight: the slot belongs to yesterday, so nothing starts.
    return taken !== null && midnightOf(clock()).getTime() === taken;
  };
  const result = queue.then(take);
  queue = result.catch(() => {});
  return result;
}

/**
 * Store one seat record (or the single skipped record). Never throws.
 *
 * @param record - The record / 記録の1件
 */
export async function recordViewpointRow(record: ViewpointShadowRecord): Promise<void> {
  try {
    await appendEvent({
      eventType: VIEWPOINT_SHADOW_EVENT,
      actorType: 'system',
      payload: { kind: record.outcome === 'skipped' ? 'skipped' : 'seat', ...record },
      correlationId: `task-${record.taskId}`,
    });
  } catch (err) {
    log.warn({ err, taskId: record.taskId }, '[viewpoint-shadow] record not written');
  }
}
