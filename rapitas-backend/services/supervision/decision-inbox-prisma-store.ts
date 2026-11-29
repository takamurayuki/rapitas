/**
 * Decision inbox Prisma stores
 *
 * The database-backed {@link InboxStore} and {@link ExclusionStore}. No model
 * is involved: every row is a plain query. Reads page through every candidate
 * (the display cap is applied later), and every exclusion change is one short
 * transaction that touches the Task row first, so the flag and its mark in
 * `AssistantAction` are always committed or rolled back together.
 */
import { prisma as defaultPrisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import type { PrismaClient } from '../../generated/prisma-postgres';
import { resolveIntegrationIdForTask } from '../github/pr-lookup';
import {
  activeInboxExcludes,
  INBOX_EXCLUDE_CAPABILITY,
  INBOX_MARK_CAPABILITIES,
  INBOX_RELEASE_CAPABILITY,
} from './decision-inbox-ownership';
import {
  BUDGET_COST_HALT_REASON,
  type ExclusionStore,
  type InboxStore,
  type PrCandidate,
} from './decision-inbox-types';

type PrismaInstance = InstanceType<typeof PrismaClient>;

const logger = createLogger('decision-inbox-prisma-store');

const UNFINISHED = { notIn: ['done', 'cancelled'] };
const PAGE = 200;

/** Read every row of an id-ordered query, one page at a time. */
async function pageAll<T extends { id: number }>(
  page: (afterId: number) => Promise<T[]>,
): Promise<T[]> {
  const out: T[] = [];
  let afterId = 0;
  for (;;) {
    const rows = await page(afterId);
    out.push(...rows);
    if (rows.length < PAGE) return out;
    afterId = rows[rows.length - 1]!.id;
  }
}

/** A write conflict or a busy SQLite file: the whole transaction is safe to run again. */
function isRetryable(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return (
    e?.code === 'P2034' ||
    /database is locked|SQLITE_BUSY|write conflict|deadlock/i.test(e?.message ?? '')
  );
}

async function withTxRetry<T>(run: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await run();
    } catch (err) {
      if (i >= attempts || !isRetryable(err)) throw err;
      logger.warn({ err, attempt: i }, 'decision inbox transaction conflicted — retrying');
    }
  }
}

function repoOf(integration: { ownerName: string; repositoryName: string } | null): string | null {
  return integration ? `${integration.ownerName}/${integration.repositoryName}` : null;
}

/**
 * Read store backed by Prisma.
 *
 * @param db - Prisma client (tests pass a SQLite one) / Prismaクライアント
 * @returns The inbox read store / 読み取りストア
 */
export function createPrismaInboxStore(db: PrismaInstance = defaultPrisma): InboxStore {
  const budgetWhere = { parentId: null, status: UNFINISHED, haltReason: BUDGET_COST_HALT_REASON };
  const securityWhere = { status: UNFINISHED, title: { startsWith: '[Security]' } };
  return {
    findHaltedTasks: () =>
      pageAll((afterId) =>
        db.task.findMany({
          where: { ...budgetWhere, id: { gt: afterId } },
          select: { id: true, title: true, haltReason: true },
          orderBy: { id: 'asc' },
          take: PAGE,
        }),
      ),
    countBudgetHalts: () => db.task.count({ where: budgetWhere }),
    findSecurityTitledTasks: () =>
      pageAll((afterId) =>
        db.task.findMany({
          where: { ...securityWhere, id: { gt: afterId } },
          select: { id: true, title: true },
          orderBy: { id: 'asc' },
          take: PAGE,
        }),
      ),
    countSecurityTitledTasks: () => db.task.count({ where: securityWhere }),

    async findAwaitingQuestions() {
      const tasks = await pageAll((afterId) =>
        db.task.findMany({
          where: { workflowStatus: 'awaiting_question', status: UNFINISHED, id: { gt: afterId } },
          select: { id: true, title: true },
          orderBy: { id: 'asc' },
          take: PAGE,
        }),
      );
      if (tasks.length === 0) return [];
      const files = await db.workflowFile.findMany({
        where: { fileType: 'question', taskId: { in: tasks.map((t) => t.id) } },
        select: { taskId: true, content: true },
      });
      const byTask = new Map(files.map((f) => [f.taskId, f.content]));
      return tasks.map((t) => ({ taskId: t.id, title: t.title, content: byTask.get(t.id) ?? '' }));
    },

    findOpenPrCandidates: () => findOpenPrCandidates(db),
  };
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
    const integrationId = await resolveIntegrationIdForTask(db, t.id).catch(() => null);
    if (integrationId == null) continue;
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

/**
 * Write store backed by Prisma.
 *
 * @param db - Prisma client (tests pass a SQLite one) / Prismaクライアント
 * @returns The exclusion store / 除外ストア
 */
export function createPrismaExclusionStore(db: PrismaInstance = defaultPrisma): ExclusionStore {
  return {
    exclude: (taskId, kinds) =>
      withTxRetry(() =>
        db.$transaction(async (tx) => {
          // Conditional: a person's earlier true makes count 0, so the inbox does not claim it.
          const r = await tx.task.updateMany({
            where: { id: taskId, autoRunExcluded: false },
            data: { autoRunExcluded: true },
          });
          if (r.count !== 1) return false;
          await tx.assistantAction.create({
            data: {
              taskId,
              capabilityId: INBOX_EXCLUDE_CAPABILITY,
              status: 'executed',
              resultJson: JSON.stringify({ kinds }),
            },
          });
          return true;
        }),
      ),

    releaseIfOwned: (taskId, reason) =>
      withTxRetry(() =>
        db.$transaction(async (tx) => {
          // Same-value write first: it takes the Task row's write order before the marks are read.
          const lock = await tx.task.updateMany({
            where: { id: taskId, autoRunExcluded: true },
            data: { autoRunExcluded: true },
          });
          const rows = await tx.assistantAction.findMany({
            where: { taskId, capabilityId: { in: INBOX_MARK_CAPABILITIES } },
            select: { id: true, taskId: true, capabilityId: true },
          });
          const excludeId = activeInboxExcludes(rows).get(taskId);
          if (excludeId == null) return false; // a person took it over, or it was never ours
          const cleared = lock.count === 1;
          if (cleared) {
            await tx.task.update({ where: { id: taskId }, data: { autoRunExcluded: false } });
          }
          // Closed out even when the flag was already false, so the mark stops claiming ownership.
          await tx.assistantAction.create({
            data: {
              taskId,
              capabilityId: INBOX_RELEASE_CAPABILITY,
              status: 'executed',
              resultJson: JSON.stringify({
                excludeId,
                reason: cleared ? reason : 'already-cleared',
              }),
            },
          });
          return cleared;
        }),
      ),

    async listOwnedTaskIds() {
      const rows = await db.assistantAction.findMany({
        where: { capabilityId: { in: INBOX_MARK_CAPABILITIES }, taskId: { not: null } },
        select: { id: true, taskId: true, capabilityId: true },
      });
      return [...activeInboxExcludes(rows).keys()].sort((a, b) => a - b);
    },
  };
}

/**
 * Tasks the inbox currently holds out of auto-run: a live inbox mark AND the
 * flag still true. One query each, so the `held` survey stays O(1) queries.
 *
 * @param db - Prisma client / Prismaクライアント
 * @returns Task ids / タスクID
 */
export async function listInboxHeldTaskIdsFrom(
  db: PrismaInstance = defaultPrisma,
): Promise<number[]> {
  const owned = await createPrismaExclusionStore(db).listOwnedTaskIds();
  if (owned.length === 0) return [];
  const rows = await db.task.findMany({
    where: { id: { in: owned }, autoRunExcluded: true },
    select: { id: true },
  });
  return rows.map((r) => r.id).sort((a, b) => a - b);
}

/** Default stores on the app's Prisma client. */
export const prismaInboxStore: InboxStore = createPrismaInboxStore();
export const prismaExclusionStore: ExclusionStore = createPrismaExclusionStore();
