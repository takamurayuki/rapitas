/**
 * restart-wait-exemption
 *
 * Tells the hang backstop that a task is only waiting for a restart wait to end:
 * dispatch is stopped, its next phase is `queued` and it has no execution row
 * or live CLI child.
 * Also remembers when that was last seen, so the task is not stopped the moment
 * the wait ends without a restart. Memory only — after a restart the backend
 * boot time takes over (resume-tenure.ts).
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';
import { isDispatchHeldByRestartWait } from '../../scheduling/auto-restart-merged-code/boundary/restart-hold-state';
import { readLiveCliChildTaskIds } from '../../scheduling/auto-restart-merged-code/restart-snapshot';

const log = createLogger('restart-wait-exemption');

const lastHeldAt = new Map<number, number>();
const readChildren = () => readLiveCliChildTaskIds();
let listCliChildTaskIds = readChildren;

/**
 * Whether the task is waiting on the restart wait rather than hung.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Task over the tenure wall / 在任上限を超えたタスク
 * @returns True only when every condition holds; false when unreadable / 全条件を満たすときだけ true
 */
export async function isWaitingOnRestart(prisma: PrismaClient, taskId: number): Promise<boolean> {
  if (!isDispatchHeldByRestartWait()) return false;
  try {
    // A row means something may be running (or is stuck): the wall keeps applying.
    const executions = await prisma.agentExecution.findMany({
      where: { status: { in: ['running', 'pending'] }, session: { config: { taskId } } },
      select: { id: true },
      take: 1,
    });
    if (executions.length > 0) return false;
    const items = await prisma.workflowQueueItem.findMany({
      where: { taskId, status: { in: ['queued', 'running'] } },
      select: { status: true },
    });
    const statuses = items.map((item) => item.status);
    if (!statuses.includes('queued') || statuses.includes('running')) return false;
    // The restart gate waits for a live child too: exempting its task would stall both.
    if (listCliChildTaskIds().includes(taskId)) return false;
  } catch (error) {
    log.warn({ err: error, taskId }, '再起動待ちの確認に失敗したため免除しません');
    return false;
  }
  lastHeldAt.set(taskId, Date.now());
  return true;
}

/**
 * Do not count time spent waiting on a restart wait as tenure.
 *
 * @param taskId - Task / タスクID
 * @param tenureStart - Epoch ms the tenure clock starts from / 在任の起点
 * @returns The later of the start and the last time the wait held the task / 起点と最後の待機時刻の遅い方
 */
export function clampToRestartHold(taskId: number, tenureStart: number): number {
  return Math.max(tenureStart, lastHeldAt.get(taskId) ?? 0);
}

/**
 * Forget every remembered wait (tests).
 *
 * @param listChildren - Replacement for the live CLI child lookup / CLI子の取得の差し替え
 */
export function resetRestartWaitExemption(listChildren = readChildren): void {
  lastHeldAt.clear();
  listCliChildTaskIds = listChildren;
}
