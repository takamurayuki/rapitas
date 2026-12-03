/**
 * decision-wait
 *
 * The reads behind a `decision` park (task 1595): whether a task waits on a human, with the same
 * definition the queue claim uses, and whether a theme still has such a parked task to come back
 * to. Read-only. Not responsible for judging the decision itself (services/supervision) or for
 * writing marks (auto-run-release-awaiting-decision.ts).
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { PARK_RESULT_PREFIX, parseParkResult } from './parked-mark';

const log = createLogger('decision-wait');

/**
 * Whether the task waits on a human: excluded from auto-run, or a pending decision.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Task to check / 対象タスク
 * @returns True while a human has to act / 人の対応待ちなら true
 * @throws {Error} When a read fails; the caller decides what unknown means / 読み取り失敗時
 */
export async function isTaskDecisionPending(
  prisma: PrismaClient,
  taskId: number,
): Promise<boolean> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { autoRunExcluded: true },
  });
  if (task?.autoRunExcluded) return true;
  // NOTE: lazy imports — parked-item is loaded by hot selection paths that never need GitHub.
  const { findPendingDecisionKinds } =
    await import('../../../supervision/decision-inbox-task-check');
  const { ghPrStateFetcher } = await import('../../../supervision/decision-inbox-service');
  const kinds = await findPendingDecisionKinds(taskId, {
    db: prisma,
    fetchState: ghPrStateFetcher,
  });
  return kinds.length > 0;
}

/**
 * Whether the theme has a `decision`-parked task that selection can pick again once the human
 * decides. A client without the queue model (older test doubles) has none; a failed read
 * answers true so an unknown state never lets the theme go idle.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @returns True when such a task exists or it cannot be told / 待機中があるか不明なら true
 */
export async function hasDecisionParkedWork(
  prisma: PrismaClient,
  themeId: number,
): Promise<boolean> {
  const model = (prisma as { workflowQueueItem?: { findMany?: unknown } }).workflowQueueItem;
  if (typeof model?.findMany !== 'function') return false;
  try {
    const items = await prisma.workflowQueueItem.findMany({
      where: { themeId, status: 'queued', result: { startsWith: PARK_RESULT_PREFIX } },
      select: { taskId: true, result: true },
    });
    const taskIds = items
      .filter((i) => parseParkResult(i.result)?.kind === 'decision')
      .map((i) => i.taskId);
    if (taskIds.length === 0) return false;
    const reclaimable = await prisma.task.count({
      where: {
        id: { in: taskIds },
        parentId: null,
        workflowDisabled: false,
        OR: [
          { status: 'todo' },
          { status: 'in-progress', workflowStatus: null },
          { status: 'in-progress', workflowStatus: { notIn: ['verify_done', 'completed'] } },
        ],
      },
    });
    return reclaimable > 0;
  } catch (err) {
    log.warn({ err, themeId }, '[decision-wait] parked work unreadable — not going idle');
    return true;
  }
}
