/**
 * ci-repair-round / publish-target
 *
 * Resolves where a CI-repair fix is published (PR number, head branch,
 * worktree) and reads the live git state of that worktree. Not responsible
 * for deciding whether to publish or what the verifier is told.
 */
import { prisma } from '../../../config';
import { runGitCommand } from '../../github/git-exec';

/** The open PR the fix belongs to and the worktree that holds it. */
export interface PublishTarget {
  prNumber: number;
  branch: string;
  cwd: string;
  baseBranch: string;
}

/** Live git state; a null field means git could not answer. */
export interface LiveGitState {
  localHead: string | null;
  remoteHead: string | null;
  dirtyCount: number | null;
}

/** git runner shape — injectable so tests never spawn git. */
export type GitRunner = (args: string[], cwd: string) => Promise<string>;

export const defaultGitRunner: GitRunner = (args, cwd) =>
  runGitCommand(args, cwd, { skipLog: true, timeoutMs: 120_000 });

const SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * Resolve the open PR, its head branch and the task's latest worktree.
 *
 * @param taskId - Task id / タスクID
 * @returns The target, or null when any part is missing or the PR is not open / 解決できなければ null
 */
export async function resolvePublishTarget(taskId: number): Promise<PublishTarget | null> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: {
        githubPrId: true,
        theme: { select: { defaultBranch: true } },
        developerModeConfig: {
          select: {
            agentSessions: {
              orderBy: { lastActivityAt: 'desc' },
              take: 1,
              select: { worktreePath: true, branchName: true },
            },
          },
        },
      },
    });
    const prNumber = task?.githubPrId ?? null;
    const session = task?.developerModeConfig?.agentSessions?.[0];
    if (prNumber == null || !session?.worktreePath) return null;
    // Scoped by the task link, not by prNumber (unique only within one repository).
    const linked = await prisma.gitHubPullRequest.findMany({
      where: { linkedTaskId: taskId },
      orderBy: { updatedAt: 'desc' },
      select: { prNumber: true, headBranch: true, baseBranch: true, state: true },
    });
    const pr = linked.find((r) => r.prNumber === prNumber);
    if (pr && pr.state !== 'open') return null;
    const branch = pr?.headBranch || session.branchName;
    if (!branch) return null;
    return {
      prNumber,
      branch,
      cwd: session.worktreePath,
      baseBranch: pr?.baseBranch || task?.theme?.defaultBranch || 'develop',
    };
  } catch {
    return null;
  }
}

/**
 * Read HEAD, the remote-tracking head of `branch` and the uncommitted count.
 *
 * @param cwd - Worktree / 作業場所
 * @param branch - PR head branch / PR のブランチ
 * @param git - git runner / git 実行関数
 * @returns Live state; unreadable parts are null / 読めない項目は null
 */
export async function readLiveGitState(
  cwd: string,
  branch: string,
  git: GitRunner = defaultGitRunner,
): Promise<LiveGitState> {
  const sha = async (ref: string): Promise<string | null> => {
    const out = await git(['rev-parse', ref], cwd).catch(() => '');
    return SHA_RE.test(out.trim()) ? out.trim() : null;
  };
  const localHead = await sha('HEAD');
  const remoteHead = await sha(`refs/remotes/origin/${branch}`);
  const status = await git(['status', '--porcelain', '--untracked-files=all'], cwd).catch(
    () => null,
  );
  const dirtyCount =
    status == null
      ? null
      : status
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean).length;
  return { localHead, remoteHead, dirtyCount };
}
