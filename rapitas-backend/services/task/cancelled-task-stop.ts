/**
 * cancelled-task-stop
 *
 * Stops everything still working on a task that was just cancelled (task 2303): its queue items,
 * its runner loop and its agent executions. Not responsible for writing the task's status
 * (task-status-write.ts) or for subtasks.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';

const CANCEL_REASON = 'Task cancelled';

/**
 * Close the task's queue items, then stop its agents. Safe to run again for the same task.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - The cancelled task / 取り消したタスクID
 * @throws When a write, the stop or the recheck fails, so that a task whose work may still be
 *   running is never reported as stopped / 停止を確かめられない場合
 */
export async function stopCancelledTaskWork(
  prisma: InstanceType<typeof PrismaClient>,
  taskId: number,
): Promise<void> {
  // NOTE: Items first, like the manual stop route: the slot is free and nothing re-takes them.
  await prisma.workflowQueueItem.updateMany({
    where: { taskId, status: { in: ['queued', 'running', 'waiting_approval'] } },
    data: { status: 'cancelled', completedAt: new Date(), errorMessage: CANCEL_REASON },
  });
  // NOTE: Dynamic so that loading the task routes does not load the orchestrators.
  const { stopTaskAgents, stopExecutions } = await import('../agents/stop-task-agents');
  await stopTaskAgents(taskId, { errorMessage: CANCEL_REASON });
  // NOTE: stopTaskAgents reads a failed execution query as "nothing to stop" and skips rows left
  // at `canceling` by an earlier failed stop. This read has no catch on purpose.
  const left = await prisma.agentExecution.findMany({
    where: {
      session: { config: { taskId } },
      status: { in: ['running', 'pending', 'waiting_for_input', 'canceling'] },
    },
    select: { id: true },
  });
  if (left.length > 0) {
    await stopExecutions(
      left.map((execution) => execution.id),
      CANCEL_REASON,
    );
  }
}
