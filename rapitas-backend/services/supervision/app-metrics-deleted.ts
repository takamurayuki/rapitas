/**
 * app-metrics-deleted
 *
 * Reads tasks that were moved to the trash (`DeletedTask`) back into the shape
 * the operation metrics count. A person deletes a bogus auto-filed task rather
 * than cancelling it, and the completed-task cleanup deletes old finished ones,
 * so counting only live `Task` rows reads 0 discarded filings and too few
 * completions. Not responsible for the counting itself.
 */
import { createLogger } from '../../config/logger';
import type { AppMetricsDb } from './app-metrics-shared';

const log = createLogger('services:app-metrics');

/** The trash marks a deleted task with this status, beside cancelled. */
export const DELETED_STATUS = 'deleted';

/** Statuses of a task that did its job before it was deleted (pruned, not discarded). */
const FINISHED_STATUSES = new Set(['done', 'completed']);

/** A deleted task as the operation metrics count it. */
export interface DeletedTaskRow {
  createdAt: Date;
  completedAt: Date | null;
  title: string;
  /** The finished status it had, or {@link DELETED_STATUS} when it was discarded. */
  status: string;
}

function toDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** The snapshot's task, or null when the trash row cannot be read. */
function fromSnapshot(json: string): DeletedTaskRow | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    log.warn({ err }, '[app-metrics] Skipped a trash row with unreadable JSON');
    return null;
  }
  const task = (parsed as { task?: Record<string, unknown> } | null)?.task;
  const createdAt = toDate(task?.createdAt);
  if (!task || !createdAt || typeof task.title !== 'string') return null;
  return {
    createdAt,
    completedAt: toDate(task.completedAt),
    title: task.title,
    // NOTE: A finished task removed by the completed-task cleanup was kept, not discarded.
    status:
      typeof task.status === 'string' && FINISHED_STATUSES.has(task.status)
        ? task.status
        : DELETED_STATUS,
  };
}

/**
 * Read the tasks deleted since a time and not restored.
 *
 * A task is deleted after it is created, so rows deleted before `since` cannot
 * have been created in any counted week. Restored rows are skipped: their task
 * is live again and is counted from `Task`.
 *
 * @param db - Database client / DBクライアント
 * @param since - Start of the oldest counted week / 最も古い週の始まり
 * @returns Readable deleted tasks / 読めた削除済みタスク
 */
export async function readDeletedTasks(db: AppMetricsDb, since: Date): Promise<DeletedTaskRow[]> {
  const rows = await db.deletedTask.findMany({
    where: { deletedAt: { gte: since }, restoredAt: null },
    select: { snapshotJson: true },
  });
  return rows.flatMap((row) => {
    const task = fromSnapshot(row.snapshotJson);
    return task ? [task] : [];
  });
}
