/**
 * verify-rounds-count
 *
 * Counts the verify→implement bounces a task had SINCE ITS LAST PLAN APPROVAL and
 * keeps the causes of the "many rounds" question (task 1953). Not responsible for
 * asking the question (verify-rounds-question.ts) or answering it (verify-rounds-answer.ts).
 */
import { prisma } from '../../config/database';
import { VERIFY_ROUNDS_CONTINUE_CAUSE } from './verify-rounds-causes';

/**
 * Cause of a counted bounce (same value as REPAIR_CAUSE in verify-self-repair-budget.ts). Not imported:
 * tests that mock that module without this export would lose their whole file.
 */
const REPAIR_CAUSE = 'verify_repair';

export {
  VERIFY_ROUNDS_QUESTION_CAUSE,
  VERIFY_ROUNDS_CONTINUE_CAUSE,
  VERIFY_MANY_ROUNDS_REASON,
  VERIFY_ROUNDS_QUESTION_ID,
} from './verify-rounds-causes';

/** Plan approvals: the count restarts after the latest of these. */
export const PLAN_APPROVAL_CAUSES = ['auto_approve_plan', 'manual_plan_approved'] as const;

/** Bounces already made when the NEXT one (the fourth) must ask instead. */
export const VERIFY_ROUNDS_ASK_AFTER = 3;

/** The columns of a transition row this module reads. */
export interface RoundRow {
  id: number;
  cause: string;
  createdAt: Date;
  metadata: string | null;
}

/** What the transitions since the last approval say. */
export interface RoundsSinceApproval {
  /** The `reason` of each counted bounce, oldest first ('' when unreadable). / 各回の理由 */
  reasons: string[];
  /** A 「続ける」 answer was recorded after the last approval. / 続ける回答の記録があるか */
  continued: boolean;
}

function reasonOf(metadata: string | null): string {
  try {
    const reason = (JSON.parse(metadata ?? '{}') as { reason?: unknown }).reason;
    return typeof reason === 'string' ? reason : '';
  } catch {
    return '';
  }
}

/**
 * Pure part of the count. Only `verify_repair` rows are bounces: `verify_repair_duplicate`
 * and every other cause is ignored by exact comparison.
 *
 * @param rows - Transition rows in any order / 遷移の行（順不同）
 * @returns Reasons of the bounces after the last approval, and whether 「続ける」 was recorded / 集計
 */
export function summarizeRoundsSinceApproval(rows: readonly RoundRow[]): RoundsSinceApproval {
  // id breaks createdAt ties so an approval and a bounce in the same millisecond keep their order.
  const sorted = [...rows].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id,
  );
  let lastApproval = -1;
  sorted.forEach((row, i) => {
    if ((PLAN_APPROVAL_CAUSES as readonly string[]).includes(row.cause)) lastApproval = i;
  });
  const since = sorted.slice(lastApproval + 1);
  return {
    reasons: since.filter((r) => r.cause === REPAIR_CAUSE).map((r) => reasonOf(r.metadata)),
    continued: since.some((r) => r.cause === VERIFY_ROUNDS_CONTINUE_CAUSE),
  };
}

/**
 * Read the bounces since the task's last plan approval (every bounce when it was never approved).
 *
 * @param taskId - Task id / タスクID
 * @returns Reasons and the 「続ける」 flag / 承認後の各回の理由と続ける回答の有無
 * @throws Whatever the database read throws; the caller falls back to the plain bounce / 読み取り失敗
 */
export async function countRoundsSinceApproval(taskId: number): Promise<RoundsSinceApproval> {
  const rows = await prisma.workflowTransition.findMany({
    where: {
      taskId,
      cause: { in: [...PLAN_APPROVAL_CAUSES, REPAIR_CAUSE, VERIFY_ROUNDS_CONTINUE_CAUSE] },
    },
    select: { id: true, cause: true, createdAt: true, metadata: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return summarizeRoundsSinceApproval(rows as RoundRow[]);
}
