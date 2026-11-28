/**
 * ci-wait-status
 *
 * Read-only lookups behind the "CI 待ち" / "CI 修正のため中断中" labels (task
 * 1554) for the task cards and the auto-run progress strip. Never writes.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { getPreemptMark } from './ci-repair-preempt-state';

/**
 * Queue-item phase written when a verify_done item is released for CI (task
 * 1554). Lives here, not in ci-wait-outcome, so read-only callers (task cards)
 * do not load the scheduler graph.
 */
export const CI_WAIT_PHASE = 'awaiting_ci';

/** Display state of a task in the CI-wait flow. */
export type CiDisplayState = 'awaiting_ci' | 'preempted_for_ci_repair';

/** Minimal task shape the lookup needs. */
export interface CiWaitCandidate {
  id: number;
  status: string;
  workflowStatus?: string | null;
}

/**
 * Ids among the candidates that wait for CI: in-progress + verify_done whose
 * latest queue item was released as `awaiting_ci`. One query for the batch,
 * none when no candidate is verify_done. Empty on any failure.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param tasks - Tasks to check / 対象タスク
 * @returns Ids waiting for CI / CI 待ちのタスクID
 */
export async function findTasksAwaitingCi(
  prisma: PrismaClient,
  tasks: CiWaitCandidate[],
): Promise<Set<number>> {
  const ids = tasks
    .filter((t) => t.status === 'in-progress' && t.workflowStatus === 'verify_done')
    .map((t) => t.id);
  if (ids.length === 0) return new Set();
  try {
    const items = await prisma.workflowQueueItem.findMany({
      where: { taskId: { in: ids } },
      orderBy: { queuedAt: 'desc' },
      select: { taskId: true, status: true, currentPhase: true },
    });
    const latest = new Map<number, { status: string; currentPhase: string | null }>();
    for (const item of items) if (!latest.has(item.taskId)) latest.set(item.taskId, item);
    return new Set(
      ids.filter((id) => {
        const item = latest.get(id);
        return item?.status === 'completed' && item.currentPhase === CI_WAIT_PHASE;
      }),
    );
  } catch {
    return new Set();
  }
}

/**
 * Whether a task currently yields its slot to a CI repair (requested, parked
 * or stopped at the ceiling).
 *
 * @param taskId - Task / タスクID
 * @returns true while preempted / 中断中なら true
 */
export function isPreemptedForCiRepair(taskId: number): boolean {
  // NOTE: only a CONFIRMED yield (parked) reads as paused; `requested` still runs.
  return getPreemptMark(taskId)?.state === 'parked';
}

/**
 * Tasks of a theme waiting for CI (for the progress strip), newest first.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @returns Waiting task ids and titles / CI 待ちのタスク
 */
export async function listThemeTasksAwaitingCi(
  prisma: PrismaClient,
  themeId: number,
): Promise<Array<{ id: number; title: string }>> {
  try {
    const tasks = await prisma.task.findMany({
      where: { themeId, status: 'in-progress', workflowStatus: 'verify_done' },
      select: { id: true, title: true, status: true, workflowStatus: true },
      orderBy: { updatedAt: 'desc' },
      take: 20,
    });
    const waiting = await findTasksAwaitingCi(prisma, tasks);
    return tasks.filter((t) => waiting.has(t.id)).map((t) => ({ id: t.id, title: t.title }));
  } catch {
    return [];
  }
}

/** One entry of the route's activeTasks list. */
export interface ActiveTaskEntry {
  id: number;
  title: string;
  role: string;
  ciState?: CiDisplayState;
}

/**
 * Mark preempted running tasks and append the theme's CI-waiting tasks
 * (`role: 'awaiting_ci'`) to the progress strip's list. Entries without a CI
 * state are returned unchanged.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @param tasks - Head and companions / 先頭と同伴
 * @returns The decorated list / CI 状態を付けた一覧
 */
export async function decorateActiveTasksWithCiState<T extends ActiveTaskEntry>(
  prisma: PrismaClient,
  themeId: number,
  tasks: T[],
): Promise<ActiveTaskEntry[]> {
  const out: ActiveTaskEntry[] = tasks.map((t) =>
    isPreemptedForCiRepair(t.id) ? { ...t, ciState: 'preempted_for_ci_repair' } : t,
  );
  for (const w of await listThemeTasksAwaitingCi(prisma, themeId)) {
    if (!out.some((t) => t.id === w.id)) {
      out.push({ id: w.id, title: w.title, role: 'awaiting_ci', ciState: 'awaiting_ci' });
    }
  }
  return out;
}
