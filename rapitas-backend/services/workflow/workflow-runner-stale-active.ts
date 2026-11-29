/**
 * workflow-runner-stale-active
 *
 * Self-heal for WorkflowRunner.activeExecutions entries whose queue item is no
 * longer 'running' in the DB (task 1165). It does NOT start or stop work itself;
 * it only reconciles the in-memory Map with the DB.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { ActiveExecution } from './workflow-runner.types';

const log = createLogger('workflow-runner-stale-active');

/**
 * Registry key of one claim: a re-claimed item gets its own entry (task 1618).
 *
 * @param itemId - Queue item id. / キュー項目ID
 * @param claimedAt - The item's startedAt at claim time. / 取得時の startedAt
 * @returns Map key. / Map のキー
 */
export function executionKey(itemId: number, claimedAt: Date | null | undefined): string {
  return `${itemId}:${claimedAt?.getTime() ?? 'none'}`;
}

/**
 * Pure: entries whose claim is not in the DB-running set.
 *
 * @param entries - Current activeExecutions values. / 現在のメモリ上の実行
 * @param dbRunningKeys - {@link executionKey}s of the running DB items. / DB上でrunningの取得キー
 * @returns Stale entries, oldest first. / 古い順の滞留エントリ
 */
export function findStaleActiveEntries(
  entries: Iterable<ActiveExecution>,
  dbRunningKeys: ReadonlySet<string>,
): ActiveExecution[] {
  return [...entries]
    .filter((e) => !dbRunningKeys.has(executionKey(e.queueItemId, e.claimedAt)))
    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
}

/**
 * Remove every activeExecutions entry of an item (it was cancelled/failed in the DB).
 * NOTE: deliberately does NOT abort the controller — an abort would make the still-attached
 * worker run its catch path, which can write queued/failed over the cancelled row.
 *
 * @param active - The runner's activeExecutions Map (mutated). / ランナーのMap
 * @param queueItemId - Queue item id to release. / 解放するキュー項目ID
 * @returns true if an entry was removed. / エントリを除去したら true
 */
export function releaseActiveExecution(
  active: Map<string, ActiveExecution>,
  queueItemId: number,
): boolean {
  let released = false;
  for (const [key, exec] of active) {
    if (exec.queueItemId !== queueItemId) continue;
    active.delete(key);
    released = true;
    log.warn(
      { queueItemId, taskId: exec.taskId },
      '[WorkflowRunner] Released activeExecutions entry after external cancel',
    );
  }
  return released;
}

/**
 * Abort every not-yet-aborted in-flight execution of a task.
 *
 * @param active - The runner's activeExecutions Map. / ランナーのMap
 * @param taskId - Task whose executions are aborted. / 中断対象タスクID
 * @returns Number of executions aborted. / 中断した実行数
 */
export function abortTaskExecutions(active: Map<string, ActiveExecution>, taskId: number): number {
  let aborted = 0;
  for (const exec of active.values()) {
    if (exec.taskId === taskId && !exec.abortController.signal.aborted) {
      exec.abortController.abort();
      aborted++;
    }
  }
  if (aborted > 0) {
    log.info(`[WorkflowRunner] Aborted ${aborted} in-flight execution(s) for task ${taskId}`);
  }
  return aborted;
}

/**
 * Remove activeExecutions entries that the DB no longer lists as running under their claim.
 * Entries with a matching running row are kept (healthy work). Fail-open: a DB error leaves the
 * Map untouched. Only entries present BEFORE the query are judged: one registered while it ran is
 * not described by its result.
 * NOTE: no abort here either (see releaseActiveExecution); no age grace — a Map entry whose
 * row is not running holds a slot for nothing, so it is dropped on the first detection.
 *
 * @param active - The runner's activeExecutions Map (mutated). / ランナーのMap
 * @returns Number of entries dropped. / 落としたエントリ数
 */
export async function dropStaleActiveExecutions(
  active: Map<string, ActiveExecution>,
): Promise<number> {
  if (active.size === 0) return 0;
  const snapshot = [...active.values()];
  let dbRunningKeys: Set<string>;
  try {
    const rows = await prisma.workflowQueueItem.findMany({
      where: { id: { in: snapshot.map((e) => e.queueItemId) }, status: 'running' },
      select: { id: true, startedAt: true },
    });
    dbRunningKeys = new Set(
      rows.map((r: { id: number; startedAt: Date | null }) => executionKey(r.id, r.startedAt)),
    );
  } catch (error) {
    log.warn({ err: error }, '[WorkflowRunner] stale-active check failed; keeping entries');
    return 0;
  }
  let dropped = 0;
  for (const exec of findStaleActiveEntries(snapshot, dbRunningKeys)) {
    const key = executionKey(exec.queueItemId, exec.claimedAt);
    if (active.get(key) !== exec) continue; // already gone or replaced during the query
    log.warn(
      { queueItemId: exec.queueItemId, taskId: exec.taskId },
      '[WorkflowRunner] activeExecutions entry has no running DB item — dropping (self-heal)',
    );
    active.delete(key);
    dropped++;
  }
  return dropped;
}
