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
import {
  findDbPendingKinds,
  readPrMaterial,
  type DecisionDbReader,
} from './decision-inbox-db-check';
import {
  activeInboxExcludes,
  INBOX_EXCLUDE_CAPABILITY,
  INBOX_MARK_CAPABILITIES,
  personClearedFlag,
  INBOX_RELEASE_CAPABILITY,
} from './decision-inbox-ownership';
import {
  BUDGET_COST_HALT_REASON,
  type ExclusionStore,
  type InboxStore,
  type PrStateFetcher,
} from './decision-inbox-types';
import { hasAppApproval, protectedFilesAwaitingPerson } from './decision-inbox-pr-approval';
import { findOpenPrCandidates } from './decision-inbox-pr-candidates';
import { countDecisionRecords } from './decision-inbox-count';

export { findOpenPrCandidates } from './decision-inbox-pr-candidates';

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
    findSecurityTitledTasks: () =>
      pageAll((afterId) =>
        db.task.findMany({
          where: { ...securityWhere, id: { gt: afterId } },
          select: { id: true, title: true },
          orderBy: { id: 'asc' },
          take: PAGE,
        }),
      ),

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
    hasAppApproval: (key) => hasAppApproval(db, key),
    autoApprovesPlan: async (taskId) => {
      const { resolveEffectiveAutoApprovePlan } =
        await import('../workflow/plan-auto-approve.policy');
      return resolveEffectiveAutoApprovePlan(taskId);
    },

    countTasksById: (ids) =>
      ids.length === 0 ? Promise.resolve(0) : db.task.count({ where: { id: { in: ids } } }),

    countQuestionItems: (taskIds) =>
      countDecisionRecords(
        taskIds,
        (id) => id,
        (ids) => db.workflowFile.count({ where: { fileType: 'question', taskId: { in: ids } } }),
      ),

    countOpenPrs: (prs) =>
      countDecisionRecords(
        prs,
        (pr) => `${pr.integrationId}|${pr.prNumber}`,
        (rows) => db.gitHubPullRequest.count({ where: { state: 'open', OR: rows } }),
      ),
  };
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
          // NOTE: A `[Security]` task stays in the inbox until it is done, so the person clearing
          // the flag is the only way "decided, run it" can be said. Without this the next pass
          // put the exclusion straight back (1946-1948). Other kinds end by themselves (an
          // answer, an approval, a lifted halt), so they are excluded again as before.
          if (kinds.every((k) => k === 'securitySpec')) {
            const last = await tx.assistantAction.findFirst({
              where: { taskId, capabilityId: { in: INBOX_MARK_CAPABILITIES } },
              orderBy: { id: 'desc' },
              select: { capabilityId: true, resultJson: true },
            });
            if (personClearedFlag(last)) return false;
          }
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

    releaseIfOwned: (taskId, reason, expectedPrMaterial) =>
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
          // Task 1537 verify F1: the collection is already stale here. Re-check, under
          // the row's write order, what the DB alone can tell, and that no PR row
          // appeared or moved since GitHub was last asked; otherwise keep the exclusion.
          const reader = tx as unknown as DecisionDbReader;
          if ((await findDbPendingKinds(reader, taskId)).length > 0) return false;
          if (
            expectedPrMaterial !== undefined &&
            (await readPrMaterial(reader, taskId)) !== expectedPrMaterial
          ) {
            return false;
          }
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

    async confirmReleasable(taskId: number, fetchState: PrStateFetcher) {
      // Material first: anything linked while GitHub is asked below makes the release refuse.
      const material = await readPrMaterial(db as unknown as DecisionDbReader, taskId);
      if (material == null) return null;
      for (const pr of await findOpenPrCandidates(db, taskId)) {
        try {
          const waiting = await protectedFilesAwaitingPerson(await fetchState(pr), pr, (key) =>
            hasAppApproval(db, key),
          );
          if (waiting.length > 0) return null;
        } catch {
          return null; // could not judge: keep the exclusion
        }
      }
      return material;
    },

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
