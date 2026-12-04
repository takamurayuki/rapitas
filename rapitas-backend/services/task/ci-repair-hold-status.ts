/**
 * CI repair hold status
 *
 * Marks tasks that are parked because a CI repair took their auto-run slot
 * (task 1554), for task responses. Read-only; parking and resuming stay in
 * services/workflow/auto-run/ci-wait/.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { yieldOf } from '../workflow/auto-run/ci-wait/ci-repair-handoff';

/** The hold shown for a parked task. repairTaskId is null if its item is gone. */
export type CiRepairHold = { repairTaskId: number | null };

/** Minimal shape this module needs from a task row. */
export interface TaskLikeForCiRepairHold {
  id: number;
  status?: string;
  haltReason?: string | null;
  workflowDisabled?: boolean | null;
  autoRunCiRepairHold?: CiRepairHold | null;
  subtasks?: TaskLikeForCiRepairHold[];
}

function flatten(tasks: TaskLikeForCiRepairHold[]): TaskLikeForCiRepairHold[] {
  return tasks.flatMap((task) => [task, ...flatten(task.subtasks ?? [])]);
}

// Same preconditions as park() in ci-repair-preempt-park.ts: a task that was
// halted or blocked afterwards is no longer just waiting for the repair.
function canBeHeld(task: TaskLikeForCiRepairHold): boolean {
  return (
    (task.status === 'todo' || task.status === 'in-progress') &&
    !task.haltReason &&
    task.workflowDisabled !== true
  );
}

/** The repair queue item id of a `parked` record, or null for anything else. */
function parkedRepairItemId(item: { id: number; result: string | null }): number | null {
  try {
    const entry = yieldOf(item);
    // `resuming` already passed canResumeYield, so the repair is no longer awaited.
    return entry?.state === 'parked' ? entry.repairItemId : null;
  } catch {
    // Malformed JSON in one row must not hide the holds of the others.
    return null;
  }
}

async function findHolds(
  prisma: PrismaClient,
  taskIds: number[],
): Promise<Map<number, CiRepairHold>> {
  const items = await prisma.workflowQueueItem.findMany({
    where: {
      taskId: { in: taskIds },
      status: 'queued',
      result: { contains: '"ciRepairYield"' },
    },
    select: { id: true, taskId: true, result: true },
  });
  const parked = items.flatMap((item) => {
    const repairItemId = parkedRepairItemId(item);
    return repairItemId == null ? [] : [{ taskId: item.taskId, repairItemId }];
  });
  if (parked.length === 0) return new Map();
  const repairs = await prisma.workflowQueueItem.findMany({
    where: { id: { in: parked.map((p) => p.repairItemId) } },
    select: { id: true, taskId: true },
  });
  const repairTaskIds = new Map(repairs.map((r) => [r.id, r.taskId]));
  return new Map(
    parked.map((p) => [p.taskId, { repairTaskId: repairTaskIds.get(p.repairItemId) ?? null }]),
  );
}

/**
 * Set `autoRunCiRepairHold` (a value or null) on every task and nested subtask.
 * Every task gets null when the lookup fails, so no hold is claimed unproven.
 *
 * @param prisma - Prisma client. / Prismaクライアント
 * @param tasks - Task rows to annotate in place. / 注釈対象のタスク
 * @returns The same array. / 同一の配列
 */
export async function attachCiRepairHold<T extends TaskLikeForCiRepairHold>(
  prisma: PrismaClient,
  tasks: T[],
): Promise<T[]> {
  const all = flatten(tasks);
  const taskIds = all.filter(canBeHeld).map((task) => task.id);
  let holds = new Map<number, CiRepairHold>();
  if (taskIds.length > 0) {
    try {
      holds = await findHolds(prisma, taskIds);
    } catch {
      // The annotation is optional; the task response must still be served.
    }
  }
  for (const task of all) {
    task.autoRunCiRepairHold = canBeHeld(task) ? (holds.get(task.id) ?? null) : null;
  }
  return tasks;
}
