/**
 * ci-repair-dependency-release
 *
 * Clears the `dependency` park of a CI repair item once its prerequisites are
 * done (task 1785), before selection checks for pending repairs — a parked
 * repair is invisible to that check, and left to the ordinary candidate order it
 * would wait behind other tasks. Not responsible for ordinary parked items
 * (parked-selection.ts) or for dispatching the repair (ci-repair-admission.ts).
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { PARK_RESULT_PREFIX, carriedResultKeys, parseParkResult } from '../parallel/parked-mark';
import { unparkQueueItem } from '../parallel/parked-item';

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

/**
 * Unpark the theme's CI repair items whose prerequisite wait has ended. Never
 * throws: a failed read or write leaves the item parked for the next tick.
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
      if (parseParkResult(row.result)?.kind !== 'dependency' || !isRepair(row)) continue;
      const open = await db.taskDependency.count({
        where: { taskId: row.taskId, dependsOn: { status: { not: 'done' } } },
      });
      // Only a positive "nothing open" ends the wait.
      if (open !== 0) continue;
      if (await unparkQueueItem(prisma, { id: row.id, result: row.result! })) {
        log.info({ taskId: row.taskId, themeId }, '[ci-repair] prerequisites done — unparked');
      }
    }
  } catch (err) {
    log.warn({ err, themeId }, '[ci-repair] dependency release failed — retried next tick');
  }
}
