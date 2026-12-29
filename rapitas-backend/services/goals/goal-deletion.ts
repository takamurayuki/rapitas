/**
 * GoalDeletion
 *
 * Deletes a goal together with its milestones (節目) and every task linked to
 * it, in ONE database transaction: either all of it goes or none of it does.
 *
 * Each task goes through `deleteTaskWithTrashInTx`, the same guarded path as a
 * single task delete (trash copy, measurement snapshot, companion close).
 * Worktree directories cannot be rolled back, so they are removed only after
 * the commit. Not responsible for HTTP shaping; see routes/organization/goals.
 */
import type { Prisma } from '../../generated/prisma-postgres';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { deleteTaskWithTrashInTx } from '../task/task-deletion';
import { planTaskWorktreeCleanup } from '../task/task-worktree-cleanup';
import { releaseThemesFromGoal } from '../task/task-theme-goal';

const logger = createLogger('goal-deletion');

/** Long enough for the 43-relation cascade of many tasks; SQLite's default is 5s. */
const TRANSACTION_TIMEOUT_MS = 120_000;

/** What the confirmation screen shows, and what a delete would remove. */
export interface GoalDeletionPreview {
  goalId: number;
  name: string;
  milestones: number;
  /** Every task linked to the goal, subtasks included — what actually goes. */
  tasks: number;
  /** Linked tasks (subtasks included) that are marked protected. */
  protectedCount: number;
}

/** How a goal deletion ended. */
export type GoalDeletionResult =
  | { outcome: 'deleted'; milestones: number; tasks: number }
  | { outcome: 'protected'; protectedCount: number }
  | { outcome: 'not_found' };

/** Injection points; the defaults are the real thing. */
export interface GoalDeletionOptions {
  /** Removes worktrees after the commit; receives the top-level task ids. */
  cleanUpWorktrees?: (taskIds: number[]) => Promise<void>;
}

/** Tasks that belong to a goal directly or through one of its milestones. */
const linkedTasks = (goalId: number): Prisma.TaskWhereInput => ({
  OR: [{ projectId: goalId }, { milestone: { projectId: goalId } }],
});

/** One task the goal delete would remove. */
interface GoalTask {
  id: number;
  parentId: number | null;
  isProtected: boolean;
}

/**
 * Every task that disappears with the goal: the directly linked ones plus all
 * their descendants. A subtask's own goal link is optional, yet deleting its
 * parent cascades to it, so count, protection scan and delete must all see it.
 *
 * @param goalId - The goal (project) id / ゴールID
 * @param db - Client to read with / 読み取りに使うクライアント
 * @returns The closure, each task once / 閉包（重複なし）
 */
async function collectGoalTasks(goalId: number, db: typeof prisma): Promise<GoalTask[]> {
  const select = { id: true, parentId: true, isProtected: true } as const;
  const found = new Map<number, GoalTask>();
  let layer: GoalTask[] = await db.task.findMany({ where: linkedTasks(goalId), select });
  while (layer.length > 0) {
    // The seen-set also stops a cyclic parentId from looping forever.
    const fresh = layer.filter((t) => !found.has(t.id));
    for (const t of fresh) found.set(t.id, t);
    if (fresh.length === 0) break;
    layer = await db.task.findMany({
      where: { parentId: { in: fresh.map((t) => t.id) } },
      select,
    });
  }
  return [...found.values()];
}

/**
 * The tasks to delete explicitly: those whose parent is not in the set. The
 * rest go with their parent (cascade) and ride in its trash copy, exactly as
 * when the parent is deleted alone. Tasks only reachable through a parent
 * cycle have no such root, so they are added as roots themselves.
 *
 * @param tasks - The closure / 閉包
 * @returns Ids to delete explicitly / 明示的に削除するID
 */
function pickRoots(tasks: GoalTask[]): number[] {
  const ids = new Set(tasks.map((t) => t.id));
  const roots = tasks.filter((t) => t.parentId === null || !ids.has(t.parentId)).map((t) => t.id);
  const children = new Map<number, number[]>();
  for (const t of tasks) {
    if (t.parentId !== null) children.set(t.parentId, [...(children.get(t.parentId) ?? []), t.id]);
  }
  const reached = new Set<number>();
  const walk = (stack: number[]) => {
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (reached.has(id)) continue;
      reached.add(id);
      stack.push(...(children.get(id) ?? []));
    }
  };
  walk([...roots]);
  for (const t of tasks) {
    if (!reached.has(t.id)) {
      roots.push(t.id);
      walk([t.id]);
    }
  }
  return roots;
}

/**
 * Count what deleting a goal would remove. The confirmation screen and the
 * delete both count through here, so the number shown is the number removed.
 *
 * @param goalId - The goal (project) id / ゴールID
 * @param db - Client to read with / 読み取りに使うクライアント
 * @returns Counts, or null when there is no such goal / 件数（無ければ null）
 */
export async function previewGoalDeletion(
  goalId: number,
  db: typeof prisma = prisma,
): Promise<GoalDeletionPreview | null> {
  const goal = await db.project.findUnique({
    where: { id: goalId },
    select: { name: true, _count: { select: { milestones: true } } },
  });
  if (!goal) return null;
  const tasks = await collectGoalTasks(goalId, db);
  return {
    goalId,
    name: goal.name,
    milestones: goal._count.milestones,
    tasks: tasks.length,
    protectedCount: tasks.filter((t) => t.isProtected).length,
  };
}

/**
 * Delete a goal, its milestones and its tasks atomically.
 *
 * Refuses (and writes nothing) when any linked task, subtasks included, is
 * protected: a parent's delete cascades to its subtasks, so a protected
 * subtask would otherwise go unnoticed. Scan and delete share one transaction
 * so a task added in between cannot slip through.
 *
 * @param goalId - The goal to delete / 削除するゴール
 * @param options - Injection points / 差し替え点
 * @returns What happened / 結果
 * @throws When a write fails; everything is rolled back first / 書き込み失敗時（全体を巻き戻した後）
 */
export async function deleteGoalWithTasks(
  goalId: number,
  options: GoalDeletionOptions = {},
): Promise<GoalDeletionResult> {
  const cleanups: Array<() => Promise<void>> = [];
  let rootIds: number[] = [];

  const result = await prisma.$transaction(
    async (rawTx): Promise<GoalDeletionResult> => {
      const tx = rawTx as unknown as typeof prisma;
      const preview = await previewGoalDeletion(goalId, tx);
      if (!preview) return { outcome: 'not_found' };
      if (preview.protectedCount > 0) {
        logger.info({ goalId, protectedCount: preview.protectedCount }, 'refused: protected tasks');
        return { outcome: 'protected', protectedCount: preview.protectedCount };
      }

      // Scanned again right before the first write: the preview above is a
      // separate read, and the protection check, the count and the roots must
      // all come from the one closure that is actually deleted.
      const tasks = await collectGoalTasks(goalId, tx);
      const protectedNow = tasks.filter((t) => t.isProtected).length;
      if (protectedNow > 0) {
        logger.info({ goalId, protectedCount: protectedNow }, 'refused: protected tasks');
        return { outcome: 'protected', protectedCount: protectedNow };
      }
      rootIds = pickRoots(tasks);

      for (const taskId of rootIds) {
        if (!options.cleanUpWorktrees) cleanups.push(await planTaskWorktreeCleanup(taskId, tx));
        const one = await deleteTaskWithTrashInTx(tx, taskId, 'user');
        // not_found is fine: an earlier root's cascade already took it (cycle
        // members). A protected root means it changed under us, so abort whole.
        if (one.outcome === 'protected') {
          throw new Error(`goal ${goalId}: task ${taskId} became protected during the delete`);
        }
      }

      // Milestones follow the project (onDelete: Cascade); GoalReflection too.
      await tx.project.delete({ where: { id: goalId } });
      await releaseThemesFromGoal(tx, goalId);
      return { outcome: 'deleted', milestones: preview.milestones, tasks: tasks.length };
    },
    { timeout: TRANSACTION_TIMEOUT_MS },
  );

  if (result.outcome === 'deleted') {
    // After the commit: directories cannot be rolled back, and a stubborn one
    // must not turn a finished delete into a failure.
    try {
      if (options.cleanUpWorktrees) await options.cleanUpWorktrees(rootIds);
      else for (const run of cleanups) await run();
    } catch (err) {
      logger.warn({ err, goalId }, 'worktree cleanup after goal deletion failed');
    }
    logger.info({ goalId, ...result }, 'goal deleted');
  }
  return result;
}
