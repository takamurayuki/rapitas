/**
 * Decision inbox: one-task check
 *
 * Whether a single task is waiting on a person right now, read straight from
 * the database and GitHub. Used where an automatic step is about to act on a
 * task (the queue claim), so the answer never depends on the periodic sync,
 * the display cap, or whether the flag was set yet.
 */
import { prisma as defaultPrisma } from '../../config/database';
import type { PrismaClient } from '../../generated/prisma-postgres';
import { findDbPendingKinds, type DecisionDbReader } from './decision-inbox-db-check';
import { hasAppApproval, protectedFilesAwaitingPerson } from './decision-inbox-pr-approval';
import { findOpenPrCandidates } from './decision-inbox-prisma-store';
import { ghPrStateFetcher } from './decision-inbox-service';
import type { DecisionKind, PrStateFetcher } from './decision-inbox-types';

type PrismaInstance = InstanceType<typeof PrismaClient>;

/** Collaborators of the check (tests swap them). */
export interface TaskDecisionCheckDeps {
  db: PrismaInstance;
  fetchState: PrStateFetcher;
}

/**
 * The decisions a task is waiting on. A PR that cannot be looked up counts
 * as waiting (`protectedPathPr`): an automatic step must not read "could not
 * tell" as "nothing to decide".
 *
 * @param taskId - Task to check / 対象タスク
 * @param deps - Collaborators (tests) / 依存
 * @returns The kinds pending; [] when nothing waits on a person / 判断待ちの種類
 */
export async function findPendingDecisionKinds(
  taskId: number,
  deps: TaskDecisionCheckDeps = { db: defaultPrisma, fetchState: ghPrStateFetcher },
): Promise<DecisionKind[]> {
  const { db } = deps;
  const task = await db.task.findUnique({ where: { id: taskId }, select: { status: true } });
  if (!task || task.status === 'done' || task.status === 'cancelled') return [];
  const kinds = new Set<DecisionKind>(
    await findDbPendingKinds(db as unknown as DecisionDbReader, taskId),
  );
  for (const pr of await findOpenPrCandidates(db, taskId)) {
    try {
      const waiting = await protectedFilesAwaitingPerson(await deps.fetchState(pr), pr, (key) =>
        hasAppApproval(db, key),
      );
      if (waiting.length > 0) kinds.add('protectedPathPr');
    } catch {
      kinds.add('protectedPathPr');
    }
  }
  return [...kinds];
}
