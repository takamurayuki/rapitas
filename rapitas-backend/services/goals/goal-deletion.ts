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
  const where = linkedTasks(goalId);
  const [tasks, protectedCount] = await Promise.all([
    db.task.count({ where }),
    db.task.count({ where: { AND: [where, { isProtected: true }] } }),
  ]);
  return { goalId, name: goal.name, milestones: goal._count.milestones, tasks, protectedCount };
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

      const rows = await tx.task.findMany({
        where: linkedTasks(goalId),
        select: { id: true, parentId: true },
      });
      const inSet = new Set(rows.map((r) => r.id));
      // Roots only: a subtask goes with its parent (cascade) and rides in the
      // parent's trash copy, exactly as when the parent is deleted alone.
      rootIds = rows.filter((r) => r.parentId === null || !inSet.has(r.parentId)).map((r) => r.id);

      for (const taskId of rootIds) {
        if (!options.cleanUpWorktrees) cleanups.push(await planTaskWorktreeCleanup(taskId, tx));
        const one = await deleteTaskWithTrashInTx(tx, taskId, 'user');
        // A root can only be refused or missing if it changed under us; either
        // way the goal must not be half-deleted, so abort the whole thing.
        if (one.outcome !== 'deleted') {
          throw new Error(`goal ${goalId}: task ${taskId} could not be deleted (${one.outcome})`);
        }
      }

      // Milestones follow the project (onDelete: Cascade); GoalReflection too.
      await tx.project.delete({ where: { id: goalId } });
      return { outcome: 'deleted', milestones: preview.milestones, tasks: preview.tasks };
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
