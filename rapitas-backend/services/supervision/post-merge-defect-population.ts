/**
 * PostMergeDefectPopulation
 *
 * Reads the auto-merged population (tasks, PRs, PrOutcome facts) from the DB.
 * Read-only; not responsible for CI history or commits (post-merge-defect-evidence).
 */
import type { MergedTask } from './post-merge-defect-evidence';

type Db = (typeof import('../../config/database'))['prisma'];

/** Causes that mean the system itself merged the task's PR (same as task-landing-classifier PUBLISH_CAUSES). */
const AUTO_MERGE_CAUSES = ['auto_merged', 'auto_merge_recovered'] as const;

/**
 * Reads auto-merged tasks in a period from the DB, with PR number, branch and PrOutcome facts.
 *
 * @param from - Period start (inclusive) / 期間開始
 * @param to - Period end (inclusive) / 期間終了
 * @param db - Database client (tests inject a fake) / DBクライアント
 * @returns One row per merge transition (callers de-duplicate per task) / マージ遷移ごとの行
 */
export async function fetchMergedPopulation(from: Date, to: Date, db?: Db): Promise<MergedTask[]> {
  const prisma = db ?? (await import('../../config/database')).prisma;
  const transitions = await prisma.workflowTransition.findMany({
    where: { cause: { in: [...AUTO_MERGE_CAUSES] }, createdAt: { gte: from, lte: to } },
    select: {
      taskId: true,
      createdAt: true,
      task: { select: { theme: { select: { workingDirectory: true } } } },
    },
    orderBy: { createdAt: 'asc' },
  });
  const taskIds = [...new Set(transitions.map((t) => t.taskId))];
  if (taskIds.length === 0) return [];
  const prs = await prisma.gitHubPullRequest.findMany({
    where: { linkedTaskId: { in: taskIds } },
    select: {
      linkedTaskId: true,
      prNumber: true,
      headBranch: true,
      integration: { select: { ownerName: true, repositoryName: true } },
    },
    orderBy: { updatedAt: 'asc' },
  });
  // Later rows win, so the most recently updated PR of a task is used.
  const prByTask = new Map(prs.map((p) => [p.linkedTaskId as number, p]));
  // NOTE: PrOutcome is keyed by owner/repo + PR number; matching on the number alone would mix repos.
  const repoKey = (repo: string, prNumber: number): string => `${repo.toLowerCase()}#${prNumber}`;
  const outcomes = await prisma.prOutcome.findMany({
    where: { prNumber: { in: [...new Set(prs.map((p) => p.prNumber))] } },
    select: { repo: true, prNumber: true, mergeSha: true, revertSha: true, failureKind: true },
    orderBy: { updatedAt: 'asc' },
  });
  const outcomeByPr = new Map(outcomes.map((o) => [repoKey(o.repo, o.prNumber), o]));
  const fallback = await resolveFallbackRepoDir(prisma);
  return transitions.map((t) => {
    const pr = prByTask.get(t.taskId) ?? null;
    const outcome = pr
      ? (outcomeByPr.get(
          repoKey(`${pr.integration.ownerName}/${pr.integration.repositoryName}`, pr.prNumber),
        ) ?? null)
      : null;
    return {
      taskId: t.taskId,
      mergedAt: t.createdAt.toISOString(),
      mergeSha: outcome?.mergeSha ?? null,
      prNumber: pr?.prNumber ?? null,
      branchName: pr?.headBranch ?? null,
      revertSha: outcome?.revertSha ?? null,
      failureKind: outcome?.failureKind ?? null,
      cwd: t.task.theme?.workingDirectory ?? fallback,
    };
  });
}

/** First theme working directory that is a git checkout, for tasks without a theme directory. */
async function resolveFallbackRepoDir(prisma: {
  theme: {
    findMany: (a: {
      where: { workingDirectory: { not: null } };
      select: { workingDirectory: true };
      orderBy: { id: 'asc' };
    }) => Promise<Array<{ workingDirectory: string | null }>>;
  };
}): Promise<string | null> {
  const { existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const themes = await prisma.theme.findMany({
    where: { workingDirectory: { not: null } },
    select: { workingDirectory: true },
    orderBy: { id: 'asc' },
  });
  for (const { workingDirectory: dir } of themes) {
    if (dir && existsSync(join(dir, '.git'))) return dir;
  }
  return null;
}
