/**
 * implementation-summary
 *
 * Public API: wires the summary builder to the database, git and gh. Read-only.
 */
import { prisma } from '../../../config/database';
import { resolveLatestSessionWorktree } from '../../agents/agent-session-resolver';
import { resolvePreferredBaseBranch } from '../../task/task-resolver';
import { resolvePrWorkingDirectory } from '../../github/pr-task-resolver';
import { blockingChecks, readPrChecks } from '../auto-merge-checks';
import { isVerificationWorktreeRoot } from '../verification-worktree';
import { getLatestJob } from '../verification-job-store';
import { buildImplementationSummary, type ImplementationSummary } from './build-summary';
import { readWorktreeChanges, type CommitEntry } from './worktree-changes';
import {
  findTaskPullRequest,
  readPullRequestCiStatus,
  readPullRequestCommits,
  readPullRequestFiles,
} from './pull-request-source';

export type { ImplementationSummary } from './build-summary';

async function readRecordedCommits(taskId: number): Promise<CommitEntry[]> {
  const rows = await prisma.gitCommit.findMany({
    where: { execution: { session: { config: { taskId } } } },
    orderBy: { createdAt: 'desc' },
    take: 100,
    select: { commitHash: true, message: true },
  });
  const unique = new Map(rows.map((r) => [r.commitHash, r.message.split('\n')[0]]));
  return [...unique].map(([sha, subject]) => ({ sha, subject }));
}

/**
 * Read a task's implementation summary.
 *
 * @param taskId - Existing task id. / タスクID
 * @returns The summary. / 実装の要約
 */
export function getImplementationSummary(taskId: number): Promise<ImplementationSummary> {
  return buildImplementationSummary(taskId, {
    findWorktree: resolveLatestSessionWorktree,
    isWorktreeRoot: isVerificationWorktreeRoot,
    preferredBaseBranch: resolvePreferredBaseBranch,
    readWorktree: (path, preferredBaseBranch) => readWorktreeChanges(path, { preferredBaseBranch }),
    readPlan: async (id) => {
      const row = await prisma.workflowFile.findFirst({
        where: { taskId: id, fileType: 'plan' },
        select: { content: true },
      });
      return row?.content ?? null;
    },
    findPullRequest: (id) => findTaskPullRequest(id, prisma),
    readPrFiles: readPullRequestFiles,
    readPrCommits: readPullRequestCommits,
    readCiStatus: (id, pr) =>
      readPullRequestCiStatus(id, pr.number, {
        workingDirectory: resolvePrWorkingDirectory,
        blocking: blockingChecks,
        readChecks: readPrChecks,
      }),
    latestJob: getLatestJob,
    recordedCommits: readRecordedCommits,
  });
}
