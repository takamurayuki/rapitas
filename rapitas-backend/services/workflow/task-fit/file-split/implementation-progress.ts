/**
 * implementation-progress
 *
 * Whether a task's worktree already holds its work (#1632): a task whose
 * implementation is under way is not split by file count. Anything that cannot
 * be checked is `unknown`, never "no changes". Not responsible for deciding
 * what to do with the answer.
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';

const log = createLogger('task-fit-implementation-progress');

/** `present` and `unknown` both forbid an automatic split. */
export type ImplementationProgress = 'none' | 'present' | 'unknown';

/** Git and disk probes, injectable for tests. */
export interface ProgressProbes {
  usable(path: string): boolean | Promise<boolean>;
  resolveBase(path: string, branch: string | null): Promise<string | null>;
  /** Changed files since the base; must throw when they cannot be read. */
  diff(path: string, branch: string | null): Promise<unknown[]>;
}

// NOTE: Imported inside each probe so loading this module pulls no git code in.
const defaultProbes: ProgressProbes = {
  async usable(path) {
    const { canReuseWorktree } =
      await import('../../../agents/orchestrator/git-operations/worktree/worktree-usable');
    return canReuseWorktree(path);
  },
  async resolveBase(path, branch) {
    const { resolveBaseRef } =
      await import('../../../agents/orchestrator/git-operations/core/diff-structured');
    return resolveBaseRef(path, branch);
  },
  async diff(path, branch) {
    const { getDiff } =
      await import('../../../agents/orchestrator/git-operations/core/diff-structured');
    return getDiff(path, undefined, branch, { strict: true });
  },
};

/**
 * Whether the task's latest worktree has a commit or an uncommitted change.
 *
 * @param taskId - Task id / タスクID
 * @param probes - Git and disk probes / git と存在確認
 * @returns none, present, or unknown when it cannot be checked / 確認できなければ unknown
 */
export async function detectImplementationProgress(
  taskId: number,
  probes: ProgressProbes = defaultProbes,
): Promise<ImplementationProgress> {
  try {
    // NOTE: Not resolveLatestSessionWorktree: it turns a DB error into null,
    // which would read as "no changes".
    const session = await prisma.agentSession.findFirst({
      where: { config: { taskId }, worktreePath: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { worktreePath: true },
    });
    if (!session?.worktreePath) return 'none';
    const path = session.worktreePath;
    // A removed worktree may leave commits on its branch only.
    if (!(await probes.usable(path))) return 'unknown';
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { theme: { select: { defaultBranch: true } } },
    });
    const branch = task?.theme?.defaultBranch ?? null;
    // Without a base the diff would miss committed work.
    if (!(await probes.resolveBase(path, branch))) return 'unknown';
    return (await probes.diff(path, branch)).length > 0 ? 'present' : 'none';
  } catch (err) {
    log.warn({ err, taskId }, '[task-fit] could not check the implementation progress');
    return 'unknown';
  }
}
