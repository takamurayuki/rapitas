/**
 * ci-repair-resume-candidate
 *
 * The item that must take the theme's next free slot before any new selection:
 * a task that yielded its slot to a CI repair, or a repair continuation that gave
 * its slot back for a wait (task 1877). Not responsible for admitting repairs
 * (ci-repair-admission.ts) or for claiming the item.
 */
import type { Prisma, WorkflowQueueItem } from '../../../../generated/prisma-postgres';
import { canResumeYield, readQueueResult, yieldOf } from './ci-repair-handoff';

/** Statuses of a continuation that only a human can move on. */
const HUMAN_WAIT_STATUSES = ['awaiting_question', 'plan_created'];

async function dispatchableTask(tx: Prisma.TransactionClient, item: WorkflowQueueItem) {
  const { dependenciesReady } = await import('../../queue-dequeue-candidate');
  const task = await tx.task.findUnique({ where: { id: item.taskId } });
  if (
    !task ||
    !['todo', 'in-progress'].includes(task.status) ||
    task.workflowDisabled ||
    task.haltReason ||
    !(await dependenciesReady(tx, item, task.parentId))
  )
    return null;
  return task;
}

function returnedContinuation(item: WorkflowQueueItem): boolean {
  const entry = readQueueResult(item.result).ciRepairContinuation as
    | { phase?: unknown; transitionId?: unknown; slotReturned?: unknown }
    | undefined;
  return (
    entry?.slotReturned === true &&
    typeof entry.phase === 'string' &&
    Number.isSafeInteger(entry.transitionId)
  );
}

/**
 * Find the queued item that is owed the theme's next slot.
 *
 * @param tx - Reservation transaction / 予約のトランザクション
 * @param themeId - Theme / テーマID
 * @returns The item, or null when none can be claimed now / 取得できる項目か null
 */
export async function findResumeCandidate(tx: Prisma.TransactionClient, themeId: number) {
  const queued = (key: string) =>
    tx.workflowQueueItem.findMany({
      where: { themeId, status: 'queued', result: { contains: `"${key}"` } },
      orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
    });
  for (const item of await queued('ciRepairYield')) {
    const entry = yieldOf(item);
    if (!entry || !(await canResumeYield(tx, entry))) continue;
    const task = await dispatchableTask(tx, item);
    if (task && (task.workflowStatus ?? 'draft') === entry.phase) return item;
  }
  for (const item of await queued('ciRepairContinuation')) {
    if (!returnedContinuation(item)) continue;
    const task = await dispatchableTask(tx, item);
    if (task && !task.autoRunExcluded && !HUMAN_WAIT_STATUSES.includes(task.workflowStatus ?? ''))
      return item;
  }
  return null;
}
