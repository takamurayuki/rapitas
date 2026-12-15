/**
 * theme-slot-policy
 *
 * Whether a task must hold a slot of its theme before its implementer starts,
 * whether it does, and whether a queued item is only waiting for one (task
 * 1574). The waiting state is derived on every read, never stored. Static
 * imports are DB-free so read-only callers can load this without the scheduler
 * graph. Not responsible for holding, enqueueing or judging overlaps.
 */
import { createLogger } from '../../../../../config/logger';
import { isValidCompanionJson, parseCompanions } from '../companion-json';

const log = createLogger('workflow:theme-slot');

/** Slot state of one task. */
export type ThemeSlotState =
  | { kind: 'not_required' }
  | { kind: 'enrolled'; themeId: number; parentId: number | null }
  | { kind: 'not_enrolled'; themeId: number; parentId: number | null }
  | { kind: 'unreadable'; themeId: number | null };

type FindUnique = (args: unknown) => Promise<Record<string, unknown> | null>;
type SlotClient = {
  task?: { findUnique?: FindUnique };
  themeAutoRun?: { findFirst?: FindUnique };
  workflowQueueItem?: {
    findMany?: (args: unknown) => Promise<Array<{ taskId: number }> | undefined>;
  };
};

/**
 * Resolve the slot state. A missing model or row is `not_required` (nothing
 * selects such a task, so holding it would never end); a failed read is
 * `unreadable`. A subtask counts as enrolled while its parent holds a slot.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Task / タスクID
 * @returns Slot state / 枠の状態
 */
export async function resolveThemeSlot(prisma: unknown, taskId: number): Promise<ThemeSlotState> {
  const db = (prisma ?? {}) as SlotClient;
  let themeId: number | null = null;
  try {
    if (typeof db.task?.findUnique !== 'function') return { kind: 'not_required' };
    const task = await db.task.findUnique({
      where: { id: taskId },
      select: { themeId: true, parentId: true },
    });
    if (typeof task?.themeId !== 'number') return { kind: 'not_required' };
    themeId = task.themeId;
    const parentId = typeof task.parentId === 'number' ? task.parentId : null;
    if (typeof db.themeAutoRun?.findFirst !== 'function') return { kind: 'not_required' };
    // NOTE: no `select` — companionTasksJson is pending client regeneration.
    const run = await db.themeAutoRun.findFirst({ where: { themeId } });
    if (run?.enabled !== true) return { kind: 'not_required' };

    const own = [taskId, ...(parentId != null ? [parentId] : [])];
    const members = parseCompanions(run.companionTasksJson).map((c) => c.taskId);
    if (typeof run.currentTaskId === 'number') members.push(run.currentTaskId);
    if (own.some((id) => members.includes(id))) return { kind: 'enrolled', themeId, parentId };
    // A broken companion list cannot prove the task is absent from it.
    if ('companionTasksJson' in run && !isValidCompanionJson(run.companionTasksJson ?? null)) {
      return { kind: 'unreadable', themeId };
    }
    return { kind: 'not_enrolled', themeId, parentId };
  } catch (err) {
    log.warn({ err, taskId }, '[theme-slot] slot state read failed');
    return { kind: 'unreadable', themeId };
  }
}

/**
 * Whether the task's next phase is the implementer.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Task / タスクID
 * @returns True when the implementer comes next / 次が実装なら true
 */
export async function isNextRoleImplementer(prisma: unknown, taskId: number): Promise<boolean> {
  const db = prisma as { task: { findUnique: FindUnique } };
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: { workflowStatus: true, workflowMode: true },
  });
  if (!task) return false;
  const guards = await import('../../../workflow-types.guards.generated');
  const status = guards.narrowWorkflowStatus(task.workflowStatus as string | null);
  const { reviewedReplanTransition } = await import('../../../requirement-replan-dispatch');
  const reviewed = await reviewedReplanTransition(
    prisma as Parameters<typeof reviewedReplanTransition>[0],
    taskId,
    status,
  );
  if (reviewed) return reviewed.role === 'implementer';
  const { getModeSettings, buildTransitions } = await import('../../../workflow-mode-config');
  const mode = guards.narrowWorkflowMode(task.workflowMode as string | null);
  return buildTransitions(await getModeSettings(mode))[status]?.role === 'implementer';
}

/**
 * Whether the task only waits for a theme slot: its next phase is the
 * implementer and the slot it needs is missing. Such a queued item is not
 * running work. A failed read is `false`, which over-counts (the safe side);
 * the implementer itself is still stopped by the gate.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Task / タスクID
 * @returns True while waiting for a slot / 枠待ちなら true
 */
export async function isAwaitingThemeSlot(prisma: unknown, taskId: number): Promise<boolean> {
  try {
    const state = await resolveThemeSlot(prisma, taskId);
    return state.kind === 'not_enrolled' && (await isNextRoleImplementer(prisma, taskId));
  } catch (err) {
    log.warn({ err, taskId }, '[theme-slot] waiting check failed — counted as active');
    return false;
  }
}

/**
 * Number of queue items matching `where` that only wait for a theme slot or,
 * without a slot of their own, for a prerequisite (task 1785). Returns 0 when the lookup fails, so a limit is never under-reported.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param where - WorkflowQueueItem filter (queued items) / 待機項目の条件
 * @returns Waiting item count / 枠待ちの件数
 */
export async function countAwaitingThemeSlotItems(prisma: unknown, where: object): Promise<number> {
  try {
    const db = prisma as SlotClient;
    const items = await db.workflowQueueItem?.findMany?.({ where, select: { taskId: true } });
    // Dynamic: dependency-wait imports this module.
    const { isIdleDependencyWait } = await import('./dependency-wait');
    let count = 0;
    for (const item of items ?? []) {
      // One `||` so an item waiting on both is counted once. A failed dependency read counts the
      // item as active (the safe side) without discarding the rest of the tally.
      if (
        (await isAwaitingThemeSlot(prisma, item.taskId)) ||
        (await isIdleDependencyWait(prisma, item.taskId).catch(() => false))
      ) {
        count++;
      }
    }
    return count;
  } catch {
    return 0;
  }
}
