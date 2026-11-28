/**
 * ci-wait-dependency
 *
 * Dependency check for dequeue (task 1554): a queue item released for CI ends as
 * `completed` (phase `awaiting_ci`) while its task is still open, so a task that
 * depends on it must keep waiting until the task itself is done.
 * Not responsible for ordinary dependency counting (queue-dequeue-candidate).
 */
import { prisma } from '../../../../config';
import { CI_WAIT_PHASE } from './ci-wait-status';

/**
 * Whether any dependency was only released for CI and its task is not done yet.
 *
 * @param deps - Dependency task ids / 依存タスクID
 * @param sessionId - Orchestra session of the candidate / オーケストラセッション
 * @returns true when the candidate must keep waiting / 待つべきなら true
 */
export async function hasUnfinishedCiWaitDependency(
  deps: number[],
  sessionId: number | null,
): Promise<boolean> {
  const where = (ids: number[]) => ({
    taskId: { in: ids },
    orchestraSessionId: sessionId,
    status: 'completed',
    currentPhase: CI_WAIT_PHASE,
  });
  if ((await prisma.workflowQueueItem.count({ where: where(deps) })) === 0) return false;
  const done = await prisma.task.findMany({
    where: { id: { in: deps }, status: 'done' },
    select: { id: true },
  });
  const doneIds = new Set(done.map((t) => t.id));
  const pending = deps.filter((id) => !doneIds.has(id));
  if (pending.length === 0) return false;
  return (await prisma.workflowQueueItem.count({ where: where(pending) })) > 0;
}
