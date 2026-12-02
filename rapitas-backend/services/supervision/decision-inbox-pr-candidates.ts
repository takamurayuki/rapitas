/**
 * Decision inbox: PR candidates
 *
 * Reads the open PRs tied to an unfinished task — the direct `linkedTaskId`
 * link and the `Task.githubPrId` fallback scoped to the task's own repository.
 * A fallback whose repository cannot be resolved while an open row could be
 * the task's is reported with no repository, so its lookup fails and the task
 * stays "unknown" (task 1537 verify, F2). Judging the PRs is elsewhere.
 */
import { createLogger } from '../../config/logger';
import type { PrismaClient } from '../../generated/prisma-postgres';
import { resolveIntegrationIdForTask } from '../github/pr-lookup';
import type { PrCandidate } from './decision-inbox-types';

type PrismaInstance = InstanceType<typeof PrismaClient>;

const logger = createLogger('decision-inbox-pr-candidates');

const UNFINISHED = { notIn: ['done', 'cancelled'] };

function repoOf(integration: { ownerName: string; repositoryName: string } | null): string | null {
  return integration ? `${integration.ownerName}/${integration.repositoryName}` : null;
}

const INTEGRATION_SELECT = { select: { ownerName: true, repositoryName: true } } as const;

/**
 * Open PRs tied to an unfinished task: the direct `linkedTaskId` link, then the `githubPrId` fallback.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param onlyTaskId - Restrict to one task (the claim check) / 対象タスクを限定
 * @returns PR candidates, possibly the same PR twice (the collector dedupes) / PR候補
 */
export async function findOpenPrCandidates(
  db: PrismaInstance,
  onlyTaskId?: number,
): Promise<PrCandidate[]> {
  const direct = await db.gitHubPullRequest.findMany({
    where: { state: 'open', linkedTaskId: onlyTaskId ?? { not: null } },
    select: {
      integrationId: true,
      prNumber: true,
      linkedTaskId: true,
      integration: INTEGRATION_SELECT,
    },
  });
  const fallbackTasks = await db.task.findMany({
    where: {
      githubPrId: { not: null },
      status: UNFINISHED,
      ...(onlyTaskId != null && { id: onlyTaskId }),
    },
    select: { id: true, githubPrId: true },
  });
  const taskIds = [
    ...new Set([
      ...direct.flatMap((p) => (p.linkedTaskId == null ? [] : [p.linkedTaskId])),
      ...fallbackTasks.map((t) => t.id),
    ]),
  ];
  if (taskIds.length === 0) return [];
  const tasks = await db.task.findMany({
    where: { id: { in: taskIds }, status: UNFINISHED },
    select: { id: true, workingDirectory: true, theme: { select: { workingDirectory: true } } },
  });
  const cwdOf = new Map(
    tasks.map((t) => [t.id, t.theme?.workingDirectory ?? t.workingDirectory ?? null]),
  );
  const out: PrCandidate[] = [];
  for (const p of direct) {
    if (p.linkedTaskId == null || !cwdOf.has(p.linkedTaskId)) continue;
    out.push({
      taskId: p.linkedTaskId,
      integrationId: p.integrationId,
      prNumber: p.prNumber,
      repository: repoOf(p.integration),
      cwd: cwdOf.get(p.linkedTaskId) ?? null,
    });
  }
  for (const t of fallbackTasks) {
    if (t.githubPrId == null || !cwdOf.has(t.id)) continue;
    // PR numbers are unique only per repository, so the number is looked up in the task's own integration.
    let integrationId: number | null;
    try {
      integrationId = await resolveIntegrationIdForTask(db, t.id);
    } catch (err) {
      integrationId = null;
      logger.warn({ err, taskId: t.id }, 'integration lookup failed — fallback PR not judged');
    }
    if (integrationId == null) {
      // Task 1537 verify F2: "could not tell which repo" is not "no PR". When an
      // open row with this number could be the task's, the PR is reported with no
      // repository to ask — its lookup then fails and the task counts as unknown
      // (exclusion kept, claim refused). With no such row there is nothing to hold.
      // NOTE: unscoped on purpose — the repo is exactly what could not be resolved. This
      // only decides to HOLD; no row found here is adopted, linked, merged or reported.
      const maybe = await db.gitHubPullRequest.count({
        where: {
          state: 'open',
          // eslint-disable-next-line local/no-unscoped-pr-number-lookup -- fail-closed hold check, adopts nothing
          prNumber: t.githubPrId,
          OR: [{ linkedTaskId: null }, { linkedTaskId: t.id }],
        },
      });
      if (maybe > 0) {
        out.push({
          taskId: t.id,
          integrationId: 0,
          prNumber: t.githubPrId,
          repository: null,
          cwd: null,
        });
      }
      continue;
    }
    const row = await db.gitHubPullRequest.findFirst({
      where: { integrationId, prNumber: t.githubPrId, state: 'open' },
      select: {
        integrationId: true,
        prNumber: true,
        linkedTaskId: true,
        integration: INTEGRATION_SELECT,
      },
    });
    // A row linked to another task belongs to that task, not to this fallback.
    if (!row || (row.linkedTaskId != null && row.linkedTaskId !== t.id)) continue;
    out.push({
      taskId: t.id,
      integrationId: row.integrationId,
      prNumber: row.prNumber,
      repository: repoOf(row.integration),
      cwd: cwdOf.get(t.id) ?? null,
    });
  }
  return out;
}
