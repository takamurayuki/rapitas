/**
 * TaskWorktreeCleanup
 *
 * Removes the git worktrees an agent left behind for a task, before the task
 * is deleted.
 *
 * Lifted out of the delete route: it is fifty lines of business logic in a
 * file whose job is to define routes, and that file is already over the hard
 * size limit (COMPONENT_SPLITTING_POLICY §3-2).
 *
 * Never throws. A worktree that will not go is worth a warning, not a refused
 * deletion — the task is going away either way, and leaving the row behind
 * because a directory is stubborn helps nobody.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { getProjectRoot } from '../../config';
import { removeWorktree } from '../agents/orchestrator/git-operations/worktree/worktree-ops';
import { resolveWorktreeBaseDir } from '../agents/orchestrator/git-operations/core/resolve-worktree-base-dir';

const logger = createLogger('task-worktree-cleanup');

/**
 * Read which worktrees a task left behind, and return the function that removes them.
 *
 * Split in two because a deletion that runs in a transaction cannot remove
 * directories until it has committed, yet by then the task row, its sessions
 * and their paths are gone. The reads happen before, the removal after.
 *
 * Never throws; the returned function never throws either.
 *
 * @param taskId - The task about to be deleted / これから削除するタスク
 * @param db - Client to read with; a transaction client reads the same snapshot the delete sees / 読み取りに使うクライアント
 * @returns Removes the worktrees when called / 呼ぶと掃除を実行する関数
 */
export async function planTaskWorktreeCleanup(
  taskId: number,
  db: Pick<typeof prisma, 'task' | 'agentSession'> = prisma,
): Promise<() => Promise<void>> {
  try {
    const task = await db.task.findUnique({
      where: { id: taskId },
      select: { workingDirectory: true, theme: { select: { workingDirectory: true } } },
    });
    if (!task) return async () => {};

    const sessionsWithWorktrees = await db.agentSession.findMany({
      where: { worktreePath: { not: null }, config: { taskId } },
      select: { id: true, worktreePath: true },
    });
    const dirs = [task.workingDirectory || task.theme?.workingDirectory, getProjectRoot()];
    return () => removeTaskWorktrees(taskId, sessionsWithWorktrees, dirs);
  } catch (cleanupError) {
    logger.warn(
      { err: cleanupError },
      `[tasks] Failed to clean up worktrees for task ${taskId}, proceeding with deletion`,
    );
    return async () => {};
  }
}

/**
 * Remove every worktree recorded against a task's agent sessions.
 *
 * @param taskId - The task about to be deleted / これから削除するタスク
 */
export async function cleanUpTaskWorktrees(taskId: number): Promise<void> {
  await (
    await planTaskWorktreeCleanup(taskId)
  )();
}

/** Remove the given sessions' worktrees; never throws. */
async function removeTaskWorktrees(
  taskId: number,
  sessionsWithWorktrees: { id: number; worktreePath: string | null }[],
  dirs: (string | null | undefined)[],
): Promise<void> {
  try {
    // NOTE: Several AgentSession rows for one task can share a worktree
    // directory (retries, self-repair bounces), so group by path before
    // calling removeWorktree — tearing the same directory down once per
    // session makes every attempt after the first look like a failure. Ported
    // from completed-task-cleanup's own copy of this loop (#825), which now
    // delegates here rather than keeping a second version.
    const sessionIdsByPath = new Map<string, number[]>();
    for (const session of sessionsWithWorktrees) {
      if (!session.worktreePath) continue;
      const ids = sessionIdsByPath.get(session.worktreePath);
      if (ids) ids.push(session.id);
      else sessionIdsByPath.set(session.worktreePath, [session.id]);
    }

    for (const [worktreePath, sessionIds] of sessionIdsByPath) {
      try {
        const removed = await removeWorktree(
          resolveWorktreeBaseDir(worktreePath, dirs),
          worktreePath,
        );
        if (!removed) {
          logger.warn(`[tasks] worktree remove refused: task ${taskId} ${worktreePath}`);
          continue;
        }
        await prisma.agentSession.updateMany({
          where: { id: { in: sessionIds } },
          data: { worktreePath: null },
        });
        logger.info(`[tasks] Cleaned up worktree for task ${taskId}: ${worktreePath}`);
      } catch (worktreeError) {
        logger.warn(
          { err: worktreeError },
          `[tasks] Failed to clean up worktree for task ${taskId}: ${worktreePath}`,
        );
      }
    }
  } catch (cleanupError) {
    logger.warn(
      { err: cleanupError },
      `[tasks] Failed to clean up worktrees for task ${taskId}, proceeding with deletion`,
    );
  }
}
