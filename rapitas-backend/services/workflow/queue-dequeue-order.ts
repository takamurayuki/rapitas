/**
 * queue-dequeue-order
 *
 * The order WorkflowQueueService.dequeue() offers its queued candidates
 * (task 1788): queue priority, then the task's own priority, then queuedAt.
 * Not responsible for reading the candidates or for judging whether one can run.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { priorityRank } from './auto-run/auto-run-selection-rank';

const log = createLogger('workflow-queue:order');

/**
 * Reorder candidates already sorted by `priority desc, queuedAt asc` so that a
 * higher task priority goes first within one queue priority. The task priority
 * is read at dequeue time instead of being copied into the queue column, where
 * the value 60 identifies a CI repair.
 *
 * @param candidates - Queued items in queue order / キュー順の候補
 * @returns A new order; the input order when there is nothing to compare or the
 *   read fails / 並べ替えた候補。読めないときは元の順
 */
export async function orderByTaskPriority<T extends { taskId: number; priority: number }>(
  candidates: T[],
): Promise<T[]> {
  if (candidates.length < 2) return candidates;
  try {
    const tasks = await prisma.task.findMany({
      where: { id: { in: candidates.map((c) => c.taskId) } },
      select: { id: true, priority: true },
    });
    const ranks = new Map(tasks.map((t) => [t.id, priorityRank(t.priority)]));
    const rankOf = (c: T) => ranks.get(c.taskId) ?? priorityRank(null);
    // Stable sort: equal keys keep the queuedAt order of the input.
    return [...candidates].sort((a, b) => b.priority - a.priority || rankOf(a) - rankOf(b));
  } catch (err) {
    log.warn({ err }, '[WorkflowQueue] Task priorities unreadable — keeping the queue order');
    return candidates;
  }
}
