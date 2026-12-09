/**
 * dependency-wait
 *
 * Whether a queue item is only waiting for an unfinished prerequisite (task
 * 1785). The state is derived on every read and never stored, so no wait can be
 * left behind when the prerequisite finishes. Static imports are DB-free so
 * transactions and read-only callers can load it. Not responsible for parking
 * (park-release.ts) or for refusing a phase (workflow-prerequisites-gate.ts).
 */
import { parseParkResult } from '../parked-mark';
import { isNextRoleImplementer, resolveThemeSlot } from './theme-slot-policy';

// NOTE: a narrow type of its own — a worktree's generated client may not know TaskDependency,
// and many test doubles have no such model.
type DependencyWaitClient = {
  taskDependency?: { count?: (args: unknown) => Promise<number> };
  task?: { findUnique?: (args: unknown) => Promise<{ workflowStatus?: string | null } | null> };
};

/**
 * Whether the task waits on a prerequisite while holding no theme slot of its
 * own: a prerequisite is open, its next phase is one the preflight refuses
 * (research from draft, or the implementer), and no slot is its own. A task that
 * still holds its slot is not idle — it must be claimed so the refusal can park
 * it. A subtask never owns a slot (its parent does).
 *
 * @param db - Prisma client or transaction / Prismaクライアントかトランザクション
 * @param taskId - Task / タスクID
 * @returns True while there is nothing to claim or count / 依存待ちで枠が無ければ true
 * @throws When the prerequisites or the task cannot be read / 依存やタスクが読めないとき
 */
export async function isIdleDependencyWait(db: unknown, taskId: number): Promise<boolean> {
  const client = (db ?? {}) as DependencyWaitClient;
  if (typeof client.taskDependency?.count !== 'function') return false;
  const open = await client.taskDependency.count({
    where: { taskId, dependsOn: { status: { not: 'done' } } },
  });
  if (!open) return false;
  const task = await client.task?.findUnique?.({
    where: { id: taskId },
    select: { workflowStatus: true },
  });
  if (!task) return false;
  const status = task.workflowStatus ?? null;
  if (status !== null && status !== 'draft' && !(await isNextRoleImplementer(db, taskId))) {
    return false;
  }
  const slot = await resolveThemeSlot(db, taskId);
  return !(slot.kind === 'enrolled' && slot.parentId == null);
}

/**
 * Whether a CI repair item is itself waiting — on a prerequisite, a re-check
 * opponent or an open PR (task 1877) — so a task that yielded its slot to the
 * repair must not keep waiting for it: the yielding task may be the very thing
 * the repair waits on.
 *
 * @param db - Prisma client or transaction / Prismaクライアントかトランザクション
 * @param item - The repair's queue item / 修正のキュー項目
 * @returns True while the repair cannot be claimed for a wait / 待ちで取得できなければ true
 * @throws When the prerequisites cannot be read / 依存が読めないとき
 */
export async function isRepairHeldByDependency(
  db: unknown,
  item: { taskId: number; status: string; result?: string | null },
): Promise<boolean> {
  if (item.status !== 'queued') return false;
  const kind = parseParkResult(item.result)?.kind;
  if (kind === 'dependency' || kind === 'recheck' || kind === 'overlap') return true;
  return isIdleDependencyWait(db, item.taskId);
}
