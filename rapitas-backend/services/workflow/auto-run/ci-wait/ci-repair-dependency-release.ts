/**
 * ci-repair-dependency-release
 *
 * Clears the park of a CI repair item once its wait is over — its prerequisites
 * are done (task 1785), or its re-check opponent or open PR is gone (task 1877) —
 * before selection checks for pending repairs: a parked repair is invisible to
 * that check, and left to the ordinary candidate order it would wait behind other
 * tasks. Not responsible for ordinary parked items (parked-selection.ts) or for
 * dispatching the repair (ci-repair-admission.ts).
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { PARK_RESULT_PREFIX, carriedResultKeys, parseParkResult } from '../parallel/parked-mark';
import { isParkedItemStillHeld, unparkQueueItem, type ParkedItem } from '../parallel/parked-item';
import { claimReleasedParked } from '../parallel/parked-selection';

const log = createLogger('ci-repair-dependency-release');

// NOTE: mirrors CI_REPAIR_PRIORITY (ci-repair-admission.ts) — not imported, because selection
// tests mock that module with only the functions selection calls.
const CI_REPAIR_PRIORITY = 60;

type Row = { id: number; taskId: number; priority: number; result: string | null };
type ReleaseClient = {
  workflowQueueItem?: { findMany?: (args: unknown) => Promise<Row[] | undefined> };
  taskDependency?: { count?: (args: unknown) => Promise<number> };
};

const isRepair = (row: Row) =>
  row.priority === CI_REPAIR_PRIORITY ||
  Object.keys(carriedResultKeys(row.result)).some((key) =>
    ['ciRepairAdmission', 'ciRepairYield', 'ciRepairContinuation'].includes(key),
  );

/** Whether the item's wait still holds. Anything unreadable keeps it waiting. */
async function stillWaits(prisma: PrismaClient, item: ParkedItem): Promise<boolean> {
  const { kind, until } = item.mark;
  if (kind === 'dependency') {
    const open = await (prisma as unknown as ReleaseClient).taskDependency!.count!({
      where: { taskId: item.taskId, dependsOn: { status: { not: 'done' } } },
    });
    // Only a positive "nothing open" ends the wait.
    return open !== 0;
  }
  if (kind !== 'recheck' && kind !== 'overlap') return true;
  // An unconfirmed PR is read again at `until`, whatever the PR rows say.
  if (until && item.result.includes('"staleWaitSince"')) return Date.now() < Date.parse(until);
  return isParkedItemStillHeld(prisma, item);
}

/** Re-read the PR of a repair that gave its slot back, then clear its mark. */
async function release(prisma: PrismaClient, item: ParkedItem): Promise<boolean> {
  let result = item.result;
  if (result.includes('"slotReturned"')) {
    // Loaded on demand: the settle path it reaches is not part of selection's graph.
    const { checkReturnedRepair } = await import('./ci-repair-stale-reservation');
    const checked = await checkReturnedRepair(prisma, item);
    if (!checked?.result) return false;
    result = checked.result;
  }
  if (item.mark.kind === 'dependency') return unparkQueueItem(prisma, { id: item.id, result });
  const task = await prisma.task.findUnique({
    where: { id: item.taskId },
    select: { workflowStatus: true },
  });
  return claimReleasedParked(prisma, { ...item, result }, task?.workflowStatus ?? null);
}

/**
 * Unpark the theme's CI repair items whose wait has ended. Never throws: a failed
 * read or write leaves the item parked for the next tick.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme being advanced / テーマID
 */
export async function releaseCiRepairDependencyWaits(
  prisma: PrismaClient,
  themeId: number,
): Promise<void> {
  const db = prisma as unknown as ReleaseClient;
  // Older test doubles have neither model.
  if (typeof db.workflowQueueItem?.findMany !== 'function') return;
  if (typeof db.taskDependency?.count !== 'function') return;
  try {
    const rows = await db.workflowQueueItem.findMany({
      where: { themeId, status: 'queued', result: { startsWith: PARK_RESULT_PREFIX } },
      select: { id: true, taskId: true, priority: true, result: true },
    });
    for (const row of rows ?? []) {
      const mark = parseParkResult(row.result);
      if (!mark || !isRepair(row)) continue;
      const item = { id: row.id, taskId: row.taskId, themeId, result: row.result!, mark };
      try {
        if (await stillWaits(prisma, item)) continue;
        if (await release(prisma, item)) {
          log.info({ taskId: row.taskId, themeId, kind: mark.kind }, '[ci-repair] wait over');
        }
      } catch (err) {
        // One item's failure must not keep the theme's other repairs parked.
        log.warn(
          { err, taskId: row.taskId },
          '[ci-repair] wait release failed — retried next tick',
        );
      }
    }
  } catch (err) {
    log.warn({ err, themeId }, '[ci-repair] wait release failed — retried next tick');
  }
}
