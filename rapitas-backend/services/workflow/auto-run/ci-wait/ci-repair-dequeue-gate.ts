/**
 * ci-repair-dequeue-gate
 *
 * Dequeue-time half of the per-theme cap for red-CI repairs (task 1554). The
 * runner dequeues by the global cap alone and ci-self-repair enqueues a repair
 * that can be picked up before any scheduler tick, so a repair item whose task
 * holds no reservation in its theme's running set is held here, as is the item
 * of a task that yielded its slot to an active repair. Reads only (it runs
 * inside the dequeue transaction); every read error fails open so a broken
 * lookup never wedges the whole queue.
 * Not responsible for making the reservation (ci-repair-admission).
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { CI_REPAIR_CAUSE, CI_REPAIR_PRIORITY } from '../../ci-self-repair';
import { activeTaskIds, readThemeActiveSet } from '../parallel/theme-active-set';
import { getPreemptMark, type PreemptMark } from './ci-repair-preempt-state';

/** A repair item queued at most this long before its ci_repair transition still counts. */
const TRANSITION_SKEW_MS = 5_000;

/** The queue-item fields the gate reads. */
export interface GateCandidate {
  taskId: number;
  themeId?: number | null;
  priority: number;
  queuedAt: Date | string;
  /** Queue item `result` JSON; carries the persisted yield record (task 1554). */
  result?: string | null;
}

type TransitionReader = Pick<PrismaClient, 'workflowTransition'>;

/** Phases after the repair's implementer finished: the yielded task may resume. */
const PAST_IMPLEMENTER_PHASES = new Set(['verify', 'verify_done', 'completed']);

/**
 * Whether a repair item's implementer is over (continuation recorded, or the item is in a
 * verify phase). Priority 60 is then no longer needed, so the yielded task resumes.
 *
 * @param item - Repair queue item fields / 修正項目の列
 * @returns true once past the implementer / 実装担当を過ぎていれば true
 */
export function isRepairPastImplementer(item: {
  currentPhase?: string | null;
  result?: string | null;
}): boolean {
  if (item.currentPhase && PAST_IMPLEMENTER_PHASES.has(item.currentPhase)) return true;
  return typeof item.result === 'string' && item.result.includes('ciRepairContinuation');
}

/** The yield record persisted in the yielding task's queue item, as a mark (restart-safe). */
function persistedYield(result: string | null | undefined): PreemptMark | undefined {
  if (!result || !result.includes('ciRepairYield')) return undefined;
  try {
    const y = (JSON.parse(result) as { ciRepairYield?: Record<string, unknown> }).ciRepairYield;
    if (!y || y.state !== 'parked' || typeof y.repairTaskId !== 'number') return undefined;
    return {
      repairTaskId: y.repairTaskId,
      repairItemId: typeof y.repairQueueItemId === 'number' ? y.repairQueueItemId : undefined,
      themeId: 0,
      requestedAt: 0,
      state: 'parked',
    };
  } catch {
    return undefined;
  }
}

/**
 * Whether an item is a red-CI repair: queued at/after the task's latest
 * ci_repair transition (later file-save transitions do not hide it).
 *
 * @param db - Prisma client or transaction / Prismaクライアント
 * @param item - Queue item / キュー項目
 * @returns true for a repair item / 修正の項目なら true
 */
export async function isRepairItem(
  db: TransitionReader,
  item: { taskId: number; queuedAt: Date | string },
): Promise<boolean> {
  const t = await db.workflowTransition.findFirst({
    where: { taskId: item.taskId, cause: CI_REPAIR_CAUSE },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  if (!t?.createdAt) return false;
  return new Date(item.queuedAt).getTime() >= new Date(t.createdAt).getTime() - TRANSITION_SKEW_MS;
}

/**
 * Whether the dequeue must skip this candidate for now (the next candidate is
 * tried). Ordinary items (priority below the repair priority, no yield mark)
 * cost no extra read.
 *
 * @param db - Dequeue transaction / 取り出しのトランザクション
 * @param candidate - Queue item being acquired / 取り出そうとしている項目
 * @returns true to hold the item / 保留するなら true
 */
export async function shouldHoldCiRepairDequeue(
  db: unknown,
  candidate: GateCandidate,
): Promise<boolean> {
  const tx = db as PrismaClient;
  try {
    // A task that yielded to a repair must not take the slot back first — until the repair's
    // implementer is over. The DB record survives a restart; the in-memory mark does not.
    const mark = getPreemptMark(candidate.taskId) ?? persistedYield(candidate.result);
    if (mark && mark.state !== 'requested') {
      const rows = (await tx.workflowQueueItem.findMany({
        where: { taskId: mark.repairTaskId, status: { in: ['queued', 'running'] } },
        select: { id: true, taskId: true, currentPhase: true, result: true },
      })) as Array<{ id: number; taskId: number; currentPhase?: string; result?: string }>;
      const live = rows.filter(
        (r) =>
          r.taskId === mark.repairTaskId &&
          (mark.repairItemId == null || r.id === mark.repairItemId),
      );
      if (live.some((r) => !isRepairPastImplementer(r))) return true;
    }
    if (candidate.priority < CI_REPAIR_PRIORITY || candidate.themeId == null) return false;
    const run = (await tx.themeAutoRun.findFirst({ where: { themeId: candidate.themeId } })) as {
      enabled?: boolean;
      status?: string;
    } | null;
    if (!run?.enabled || run.status !== 'running') return false;
    if (!(await isRepairItem(tx, candidate))) return false;
    // NOTE: readThemeActiveSet, not loadThemeActiveSet — the latter may release
    // stale slots, and this runs inside the Serializable dequeue transaction.
    const set = await readThemeActiveSet(tx, candidate.themeId);
    if (!set.readable) return false;
    return !activeTaskIds(set).includes(candidate.taskId);
  } catch {
    return false;
  }
}

/**
 * Whether a queued item is a repair waiting for its theme's reservation —
 * the same decision as the gate, for detectors that must not alarm on it.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param candidate - Queued item / 待っている項目
 * @returns true while the repair waits for a theme slot / テーマの枠待ちなら true
 */
export async function isCiRepairAwaitingThemeSlot(
  db: unknown,
  candidate: GateCandidate,
): Promise<boolean> {
  return shouldHoldCiRepairDequeue(db, candidate);
}

/**
 * How many queued red-CI repairs the gate is holding for a theme reservation.
 * The queue-starvation detector discounts them: the runner is not failing to
 * dispatch them, it is told not to. Zero on any read error (keeps alarming).
 *
 * @param db - Prisma client / Prismaクライアント
 * @returns Held repair items / 保留中の修正の件数
 */
export async function countCiRepairsAwaitingThemeSlot(db: unknown): Promise<number> {
  try {
    const queued = await (db as PrismaClient).workflowQueueItem.findMany({
      where: { status: 'queued', priority: { gte: CI_REPAIR_PRIORITY }, themeId: { not: null } },
      select: { taskId: true, themeId: true, priority: true, queuedAt: true },
    });
    let held = 0;
    for (const item of queued) if (await isCiRepairAwaitingThemeSlot(db, item)) held++;
    return held;
  } catch {
    return 0;
  }
}
