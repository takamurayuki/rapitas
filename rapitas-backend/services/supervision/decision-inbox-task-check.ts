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
import { protectedFilesAwaitingDecision } from './decision-inbox-pr-state';
import { findOpenPrCandidates } from './decision-inbox-prisma-store';
import { questionNeedsHuman } from './decision-inbox-question';
import { SECURITY_TITLE_PREFIX } from './decision-inbox-security';
import { ghPrStateFetcher } from './decision-inbox-service';
import {
  BUDGET_COST_HALT_REASON,
  type DecisionKind,
  type PrStateFetcher,
} from './decision-inbox-types';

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
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: { title: true, status: true, parentId: true, haltReason: true, workflowStatus: true },
  });
  if (!task || task.status === 'done' || task.status === 'cancelled') return [];
  const kinds = new Set<DecisionKind>();
  if (task.parentId == null && task.haltReason === BUDGET_COST_HALT_REASON) kinds.add('budgetHalt');
  if (task.title.startsWith(SECURITY_TITLE_PREFIX)) kinds.add('securitySpec');
  if (task.workflowStatus === 'awaiting_question') {
    const file = await db.workflowFile.findFirst({
      where: { taskId, fileType: 'question' },
      select: { content: true },
    });
    if (file && questionNeedsHuman(file.content)) kinds.add('specDecision');
  }
  for (const pr of await findOpenPrCandidates(db, taskId)) {
    try {
      if (protectedFilesAwaitingDecision(await deps.fetchState(pr)).length > 0) {
        kinds.add('protectedPathPr');
      }
    } catch {
      kinds.add('protectedPathPr');
    }
  }
  return [...kinds];
}
