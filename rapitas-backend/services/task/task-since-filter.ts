/**
 * Task since filter
 *
 * Builds the OR conditions of the incremental `GET /tasks?since=` fetch. The
 * remaining filters (theme, status, ...) stay in the route.
 */
import type { Prisma, PrismaClient } from '../../generated/prisma-postgres';

/**
 * Surface a parent when EITHER it changed OR any of its subtasks changed. A
 * subtask status change does not bump the parent's updatedAt, so without the
 * subtask clause the parent's nested `subtasks` (and the card's progress bar /
 * status) never refreshed.
 *
 * Queue items count as a change too: parking at acquisition, clearing a CI
 * repair yield and cancelling on stop write only WorkflowQueueItem, so the
 * card's hold badge would otherwise never appear or never go away.
 *
 * @param prisma - Prisma client. / Prismaクライアント
 * @param since - Boundary of the previous fetch. / 前回取得の境界
 * @returns Conditions to pass as `where.OR`. / where.OR に渡す条件
 */
export async function buildTaskSinceConditions(
  prisma: PrismaClient,
  since: Date,
): Promise<Prisma.TaskWhereInput[]> {
  const base: Prisma.TaskWhereInput[] = [
    { updatedAt: { gt: since } },
    { subtasks: { some: { updatedAt: { gt: since } } } },
  ];
  try {
    // Not narrowed by `result`: a rewritten result would hide the removal.
    const items = await prisma.workflowQueueItem.findMany({
      where: { updatedAt: { gt: since } },
      select: { taskId: true },
    });
    const ids = [...new Set(items.map((item) => item.taskId))];
    if (ids.length === 0) return base;
    return [...base, { id: { in: ids } }, { subtasks: { some: { id: { in: ids } } } }];
  } catch {
    // Losing the queue clause only delays the badge; the list must still load.
    return base;
  }
}
