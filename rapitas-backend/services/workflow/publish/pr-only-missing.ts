/**
 * pr-only-missing
 *
 * Tells whether the verified commit is already on origin and only the PR is
 * missing. Not responsible for creating the PR. Fails closed: anything that
 * cannot be read answers false, so publication stays withheld.
 */
import {
  readLocalBranchHead,
  readRemoteBranchHead,
} from '../../agents/orchestrator/git-operations/pr/create/remote-branch-head';

/**
 * @param p - Task, worktree, branch and the revision the gate verified / 入力
 * @returns True when both heads are the verified commit and no PR is open / PR だけ無いなら true
 */
export async function isPrOnlyMissing(p: {
  taskId: number;
  gitCwd: string;
  branchName: string | null | undefined;
  verifiedRevision: string | null;
}): Promise<boolean> {
  if (!p.branchName || !p.verifiedRevision) return false;
  try {
    if ((await readLocalBranchHead(p.gitCwd, p.branchName)) !== p.verifiedRevision) return false;
    if ((await readRemoteBranchHead(p.gitCwd, p.branchName)) !== p.verifiedRevision) return false;
    // NOTE: read directly — findOpenPrForTask turns a read failure into "no PR".
    const { prisma } = await import('../../../config/database');
    const open = await prisma.gitHubPullRequest.findFirst({
      where: { linkedTaskId: p.taskId, state: 'open' },
      select: { id: true },
    });
    return open === null;
  } catch {
    return false;
  }
}
