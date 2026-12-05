/**
 * implementation-summary
 *
 * Public API: wires the summary builder to the database, git and gh. Read-only.
 */
import { prisma } from '../../../config/database';
import { resolveLatestSessionWorktree } from '../../agents/agent-session-resolver';
import { resolvePreferredBaseBranch } from '../../task/task-resolver';
import { resolvePrWorkingDirectory } from '../../github/pr-task-resolver';
import { resolveIntegrationIdForTask } from '../../github/pr-lookup';
import { makeOwnerRepoString } from '../../github/owner-repo';
import { isConflictResolutionTaskFor } from '../auto-merge-recovery';
import { resolveEffectiveWorkflowDisabled } from '../workflow-disabled';
import { blockingChecks, readPrChecks } from '../auto-merge-checks';
import { isVerificationWorktreeRoot } from '../verification-worktree';
import { getLatestJob } from '../verification-job-store';
import { buildImplementationSummary, type ImplementationSummary } from './build-summary';
import {
  hasCommitObject,
  readCommitPatchFiles,
  readPullRequestCommitsWithDates,
} from './conflict-git';
import { readConflictWork, type ConflictIo } from './conflict-source';
import { readImplementerRuns } from './implementer-run';
import { readWorktreeChanges, type CommitEntry } from './worktree-changes';
import { hashPaths } from './verification-view/content-snapshot';
import {
  findTaskPullRequest,
  readPullRequestCiStatus,
  readPullRequestCommits,
  readPullRequestFiles,
  type PullRequestRef,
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

// The task's own linked PR, if any, is not the PR whose conflict it resolves.
async function findConflictPullRequest(
  taskId: number,
  prNumber: number,
): Promise<PullRequestRef | null> {
  const own = await findTaskPullRequest(taskId, prisma);
  if (own?.number === prNumber) return own;
  const integrationId = await resolveIntegrationIdForTask(prisma, taskId);
  if (integrationId == null) return null;
  const row = await prisma.gitHubPullRequest.findFirst({
    where: { integrationId, prNumber },
    select: {
      url: true,
      state: true,
      headBranch: true,
      integration: { select: { ownerName: true, repositoryName: true } },
    },
  });
  if (!row) return null;
  return {
    number: prNumber,
    url: row.url,
    state: row.state,
    headBranch: row.headBranch,
    repo: row.integration
      ? makeOwnerRepoString(row.integration.ownerName, row.integration.repositoryName)
      : null,
  };
}

const conflictIo: ConflictIo = {
  conflictPrNumber: async (taskId) => {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { title: true, githubPrId: true },
    });
    const prNumber = task?.githubPrId;
    return prNumber != null && isConflictResolutionTaskFor(prNumber, task?.title) ? prNumber : null;
  },
  findPullRequest: findConflictPullRequest,
  readCommits: readPullRequestCommitsWithDates,
  workingDirectory: resolvePrWorkingDirectory,
  hasCommit: hasCommitObject,
  readFiles: readCommitPatchFiles,
};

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
    hashContent: hashPaths,
    recordedCommits: readRecordedCommits,
    implementerRuns: (id) => readImplementerRuns(id, prisma, resolveEffectiveWorkflowDisabled),
    conflictWork: (id, runs, onPartial) => readConflictWork(id, runs, conflictIo, onPartial),
  });
}
