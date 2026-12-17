/**
 * Decision inbox: database-only re-checks
 *
 * The parts of "does this task wait on a person?" that the database alone can
 * answer (a cost halt, a `[Security]` title, a gated or security question),
 * and a fingerprint of the open PR rows tied to a task. Both read through any
 * client — including a transaction — so a release can re-check them after it
 * has taken the Task row's write order (task 1537 verify, F1). GitHub is never
 * read here; the PR judgement stays outside transactions.
 */
import { questionNeedsHuman } from './decision-inbox-question';
import { SECURITY_TITLE_PREFIX } from './decision-inbox-security';
import { BUDGET_COST_HALT_REASON, type DecisionKind } from './decision-inbox-types';
import { INBOX_MARK_CAPABILITIES, personClearedFlag } from './decision-inbox-ownership';

/** The delegates the checks read; satisfied by the Prisma client and by a transaction. */
export interface DecisionDbReader {
  task: {
    findUnique(args: {
      where: { id: number };
      select: {
        title: true;
        status: true;
        parentId: true;
        haltReason: true;
        workflowStatus: true;
        githubPrId: true;
      };
    }): Promise<{
      title: string;
      status: string;
      parentId: number | null;
      haltReason: string | null;
      workflowStatus: string | null;
      githubPrId: number | null;
    } | null>;
  };
  workflowFile: {
    findFirst(args: {
      where: { taskId: number; fileType: 'question' };
      select: { content: true };
    }): Promise<{ content: string } | null>;
  };
  /** Optional: a stand-in client without it has no marks, so nothing was released. */
  assistantAction?: {
    findFirst(args: {
      where: { taskId: number; capabilityId: { in: string[] } };
      orderBy: { id: 'desc' };
      select: { capabilityId: true; resultJson: true };
    }): Promise<{ capabilityId: string; resultJson: string | null } | null>;
  };
  gitHubPullRequest: {
    findMany(args: {
      where: { state: 'open'; OR: Array<{ linkedTaskId: number } | { prNumber: number }> };
      select: { id: true; updatedAt: true };
      orderBy: { id: 'asc' };
    }): Promise<Array<{ id: number; updatedAt: Date }>>;
  };
}

const TASK_SELECT = {
  title: true,
  status: true,
  parentId: true,
  haltReason: true,
  workflowStatus: true,
  githubPrId: true,
} as const;

/** Whether the task's newest inbox mark is a person clearing the exclusion. */
async function securityReleasedByPerson(db: DecisionDbReader, taskId: number): Promise<boolean> {
  if (!db.assistantAction) return false;
  const last = await db.assistantAction.findFirst({
    where: { taskId, capabilityId: { in: INBOX_MARK_CAPABILITIES } },
    orderBy: { id: 'desc' },
    select: { capabilityId: true, resultJson: true },
  });
  return personClearedFlag(last);
}

/**
 * The decisions the database alone shows a task waiting on. A PR decision is
 * not judged here (it needs GitHub).
 *
 * @param db - Client or transaction / クライアントまたはトランザクション
 * @param taskId - Task to check / 対象タスク
 * @returns Pending kinds among budgetHalt, securitySpec, specDecision / DBだけで分かる判断待ち
 */
export async function findDbPendingKinds(
  db: DecisionDbReader,
  taskId: number,
): Promise<DecisionKind[]> {
  const task = await db.task.findUnique({ where: { id: taskId }, select: TASK_SELECT });
  if (!task || task.status === 'done' || task.status === 'cancelled') return [];
  const kinds = new Set<DecisionKind>();
  if (task.parentId == null && task.haltReason === BUDGET_COST_HALT_REASON) kinds.add('budgetHalt');
  // NOTE: A `[Security]` title waits on a person until a person says "run it". The only record
  // of that is the person clearing autoRunExcluded (a human-sourced mark, newest for the task).
  // Without it nothing could ever start such a task: the claim gate refused it every pass and
  // a hand-started run held no slot (1946-1948, 2026-12-18).
  if (task.title.startsWith(SECURITY_TITLE_PREFIX) && !(await securityReleasedByPerson(db, taskId)))
    kinds.add('securitySpec');
  if (task.workflowStatus === 'awaiting_question') {
    const file = await db.workflowFile.findFirst({
      where: { taskId, fileType: 'question' },
      select: { content: true },
    });
    if (file && questionNeedsHuman(file.content)) kinds.add('specDecision');
  }
  return [...kinds];
}

/**
 * A comparable fingerprint of the open PR rows that can tie a PR to the task:
 * its direct links, and rows numbered like its `githubPrId`. Linking a PR,
 * a new head (the mirror row's `updatedAt`) or a changed `githubPrId` all
 * change it.
 *
 * @param db - Client or transaction / クライアントまたはトランザクション
 * @param taskId - Task to fingerprint / 対象タスク
 * @returns The fingerprint; null when the task row is gone / PR材料の指紋
 */
export async function readPrMaterial(db: DecisionDbReader, taskId: number): Promise<string | null> {
  const task = await db.task.findUnique({ where: { id: taskId }, select: TASK_SELECT });
  if (!task) return null;
  const rows = await db.gitHubPullRequest.findMany({
    where: {
      state: 'open',
      OR: [
        { linkedTaskId: taskId },
        ...(task.githubPrId != null ? [{ prNumber: task.githubPrId }] : []),
      ],
    },
    select: { id: true, updatedAt: true },
    orderBy: { id: 'asc' },
  });
  return JSON.stringify({ g: task.githubPrId, p: rows.map((r) => [r.id, r.updatedAt.getTime()]) });
}
