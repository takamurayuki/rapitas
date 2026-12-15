/**
 * auto-commit-git-target
 *
 * Resolves which session, branch, base branch and directory the auto-commit/PR
 * pipeline runs git against. The working directory itself is resolved by
 * commit-cwd; nothing here touches git.
 */
import { createLogger } from '../../../config/logger';

// Same logger name as the route this was split out of, so the log lines are unchanged.
const log = createLogger('routes:workflow:auto-commit');

interface SessionLike {
  id: number;
  branchName: string | null;
  worktreePath: string | null;
}

/**
 * @param input.task - Task with its theme and latest agent session / テーマと最新セッションを持つタスク
 * @param input.execConfig - The task's execution config, if any / 実行設定
 * @param input.workingDirectory - Directory used when there is no worktree / worktree が無い場合の場所
 * @returns Session, branch, base branch and git cwd / セッション・ブランチ・base・git の実行場所
 */
export function resolveAutoCommitGitTarget<S extends SessionLike>(input: {
  taskId: number;
  task: {
    theme?: { defaultBranch: string | null } | null;
    developerModeConfig?: { agentSessions?: S[] } | null;
  };
  execConfig: object | null;
  workingDirectory: string;
}) {
  const { taskId, task, execConfig, workingDirectory } = input;
  const latestSession = task.developerModeConfig?.agentSessions?.[0];
  const branchName = latestSession?.branchName;
  const targetBranch =
    ((execConfig as Record<string, unknown> | null)?.targetBranch as string) ||
    task.theme?.defaultBranch ||
    'develop';

  // CRITICAL: git commit / push / PR commands MUST run inside the
  // per-task worktree, not the dev project root. Earlier code passed
  // `workingDirectory` (project root) to all git commands, which:
  //   - committed against whatever branch was checked out at the root
  //   - never touched the agent's actual changes (those live in the
  //     worktree on the task branch)
  //   - silently produced "no diff" or no-op commits
  // Fall back to `workingDirectory` only when no worktree exists, so
  // callers that already work without isolation keep functioning.
  const gitCwd = latestSession?.worktreePath || workingDirectory;
  if (latestSession?.worktreePath) {
    log.info(
      { taskId, worktreePath: latestSession.worktreePath, branchName },
      '[Workflow] Running git operations inside per-task worktree',
    );
  } else {
    log.warn(
      { taskId, workingDirectory, branchName },
      '[Workflow] No worktree on session — git operations will run on the dev project root (NOT isolated)',
    );
  }
  return { latestSession, branchName, targetBranch, gitCwd };
}
