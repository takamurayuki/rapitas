/** Atomically hold an unchanged reviewed task; never completes it or dispatches work. */
import type { PrismaClient } from '../../generated/prisma-postgres';
import type { CompletionReviewReceipt } from './requirement-replan-commit';
import { THEME_STOP_INTENT } from '../agents/theme-stop-intent';
import { withTaskLifecycleLock } from './task-lifecycle-lock';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import { taskExecutionFilter } from './auto-run/task-execution-sessions';
import { writeBlockedTaskWithReasonInTx } from './blocked-task-write';
import { isBlockedTaskConflict } from './blocked-write-support';

/**
 * Block a reviewed task whose diff is empty, CAS on the receipt's version.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param receipt - The server-held review receipt / 受領書
 * @param reason - Why the completion gate refused / 完了ゲートの理由
 * @param atStatus - Workflow status the task is held at (`in_progress` while under review, task 1687) / 評価時の状態
 * @throws {Error} When the execution, a stop or the task changed since the review / 変化があった場合
 */
export async function blockReviewedEmptyDiff(
  db: PrismaClient,
  receipt: CompletionReviewReceipt,
  reason: string,
  atStatus = 'verify_done',
): Promise<void> {
  const taskId = receipt.taskId;
  let shortcutWithdrawn: boolean | undefined;
  await withTaskLifecycleLock(taskId, () =>
    db.$transaction(
      async (tx) => {
        // NOTE: Session ids first — the relation filter scanned AgentExecution on SQLite.
        const ofTask = await taskExecutionFilter(tx, taskId);
        const execution = ofTask
          ? await tx.agentExecution.findFirst({
              where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
              orderBy: { id: 'desc' },
              select: { id: true, status: true, startedAt: true },
            })
          : null;
        if ((execution?.id ?? null) !== receipt.executionId)
          throw new Error('Empty-diff block held: execution superseded');
        if (['canceled', 'cancelled', 'canceling', 'cancelling'].includes(execution?.status ?? ''))
          throw new Error('Empty-diff block held: execution stopped');
        const stop = await tx.workflowTransition.findFirst({
          where: {
            taskId,
            cause: {
              in: [
                THEME_STOP_INTENT,
                'manual_execution_stop_revert',
                'manual_execution_stop_withdraw',
                'auto_run_stop_revert',
              ],
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { createdAt: true },
        });
        if (stop && (!execution?.startedAt || execution.startedAt <= stop.createdAt))
          throw new Error('Empty-diff block held: stop not resumed');
        const written = await writeBlockedTaskWithReasonInTx(tx, {
          taskId,
          cause: 'verify_no_changes',
          reason: reason || '実装の変更がないため停止しました',
          actor: 'verifier',
          phase: 'verify',
          source: 'reviewed-empty-diff',
          rowStatus: { fromStatus: atStatus, toStatus: atStatus },
          invariantViolation: true,
          invariantMessage:
            'Verification passed without implementation changes or evidence justifying no change. Further verification is required.',
          expected: {
            status: 'in-progress',
            workflowStatus: atStatus,
            updatedAt: receipt.evaluatedUpdatedAt,
          },
        }).catch((err: unknown) => {
          if (isBlockedTaskConflict(err)) throw new Error('Empty-diff block held: task changed');
          throw err;
        });
        shortcutWithdrawn = written.shortcutWithdrawn;
      },
      { isolationLevel: 'Serializable' },
    ),
  );
  if (shortcutWithdrawn) {
    const { finishWithdraw } = await import('./no-change-shortcut/withdraw');
    await finishWithdraw(taskId);
  }
}
