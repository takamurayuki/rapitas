/**
 * requirement-replan-exhausted
 *
 * The one durable exit of an exhausted requirement-replan budget: block with its reason row inside
 * the review transaction, then notify. Not responsible for deciding the budget is exhausted
 * (requirement-replan-decision).
 */
import type { Prisma, PrismaClient } from '../../generated/prisma-postgres';
import { createLogger } from '../../config/logger';
import { writeBlockedTaskWithReasonInTx } from './blocked-task-write';
import { isBlockedTaskConflict } from './blocked-write-support';

const log = createLogger('workflow:requirement-replan-commit');

/**
 * Cause for the audit row written when a requirement-replan budget is
 * exhausted (absolute `priorReplans >= 3`, or the task-956 60-minute window
 * guard) and the task is blocked as a result. Deliberately distinct from
 * REQUIREMENT_REPLAN_CAUSE so it is never itself counted toward
 * `priorReplans` on a later attempt.
 */
export const REQUIREMENT_REPLAN_EXHAUSTED_CAUSE = 'requirement_replan_budget_exhausted';

/**
 * Block a task whose replan budget is spent, only while it still holds the revision just read.
 *
 * @param tx - The review transaction / 審査のトランザクション
 * @param task - Task as read in that transaction / 読み取ったタスク
 * @param detail - Budget facts kept on the row / 行に残す内訳
 * @returns True when the hold landed; false when the task had moved / 停止できたら true
 */
export async function holdExhaustedReplanInTx(
  tx: Prisma.TransactionClient,
  task: { id: number; status: string; workflowStatus: string | null; updatedAt: Date },
  detail: { priorReplans: number; windowExhausted: boolean; reason: string | null },
): Promise<boolean> {
  // Prior to task 956 this reason was returned with no state change — the
  // caller (verify-gate) just threw, and the same verify→replan cycle could be
  // re-entered on the next attempt. Blocking here once gives budget_exhausted a
  // single, durable exit regardless of which budget (absolute or windowed) tripped.
  try {
    await writeBlockedTaskWithReasonInTx(tx, {
      taskId: task.id,
      cause: REQUIREMENT_REPLAN_EXHAUSTED_CAUSE,
      reason: detail.reason || '要件差し戻しが上限に達しても収束しないため停止しました',
      actor: 'system',
      phase: 'plan',
      source: 'requirement-replan-exhausted',
      rowStatus: { fromStatus: task.workflowStatus, toStatus: task.workflowStatus ?? 'blocked' },
      metadata: {
        priorReplans: detail.priorReplans,
        windowExhausted: detail.windowExhausted,
      },
      expected: {
        status: task.status,
        workflowStatus: task.workflowStatus,
        updatedAt: task.updatedAt,
      },
    });
    return true;
  } catch (err) {
    if (isBlockedTaskConflict(err)) return false;
    throw err;
  }
}

/**
 * Tell a person the task needs them. Best-effort: the hold and its row are already durable.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Blocked task / 停止したタスク
 */
export async function notifyReplanExhausted(db: PrismaClient, taskId: number): Promise<void> {
  try {
    await db.notification.create({
      data: {
        type: 'blocked_escalation',
        title: 'ブロックされたタスクが対応待ちです',
        message: `#${taskId} は要件差し戻し（requirement replan）が収束せず自動再試行の対象外になりました。差し戻しが繰り返されている受入基準・plan/verify の内容を確認してください。`,
        link: `/tasks?taskId=${taskId}`,
        metadata: JSON.stringify({ taskId, source: 'requirement_replan_budget_exhausted' }),
      },
    });
  } catch (err) {
    log.warn({ err, taskId }, '[requirement-replan] budget-exhausted notification failed');
  }
}
