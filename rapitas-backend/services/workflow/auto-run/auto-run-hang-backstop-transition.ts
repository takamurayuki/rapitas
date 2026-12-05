/**
 * auto-run-hang-backstop-transition
 *
 * Blocks a task for the hang backstop together with its WorkflowTransition row, and
 * owns the cause/metadata keys the reconciler reads back. It does NOT decide
 * whether the backstop fires (auto-run-active-decision) or how a blocked task
 * is recovered (blocked-unstarted-restore).
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';
import { blockTaskOrRecordReason } from '../blocked-write-support';

const log = createLogger('theme-auto-run-scheduler');

/** Transition cause written when the hang backstop force-blocks a task. */
export const HANG_BACKSTOP_CAUSE = 'auto_run_hang_backstop';

/** Metadata key: true when the task had no execution since it became current. */
export const NEVER_EXECUTED_SINCE_CURRENT_KEY = 'neverExecutedSinceCurrent';

/**
 * Block a task for a backstop force-stop and record the transition INTO blocked.
 *
 * fromStatus is the task's prior state (workflowStatus, or task.status when the
 * workflow never started) so retro timelines attribute dwell time correctly; a
 * self-loop would show "nothing changed". Never throws.
 *
 * @param prisma - Client that can open a transaction / トランザクションを開けるクライアント
 * @param taskId - Task to block / ブロックするタスク
 * @param state - Pre-stop task state read before the blocked write / ブロック前のタスク状態
 * @param wallMinutes - Wall budget in minutes / 壁時間（分）
 * @param neverExecuted - No execution since the task became current / 現在期間に実行が無かったか
 */
export async function recordHangBackstopBlock(
  prisma: Pick<PrismaClient, '$transaction'>,
  taskId: number,
  state: { status: string | null; workflowStatus: string | null } | null,
  wallMinutes: number,
  neverExecuted: boolean,
): Promise<void> {
  await blockTaskOrRecordReason(
    prisma,
    {
      taskId,
      cause: HANG_BACKSTOP_CAUSE,
      reason: `自動実行の壁時間（${wallMinutes}分）を超えたため強制停止しました`,
      actor: 'system',
      source: 'auto-run-hang-backstop',
      rowStatus: {
        fromStatus: state?.workflowStatus ?? state?.status ?? null,
        toStatus: 'blocked',
      },
      metadata: {
        wallMinutes,
        workflowStatus: state?.workflowStatus ?? null,
        taskStatusFrom: state?.status ?? null,
        [NEVER_EXECUTED_SINCE_CURRENT_KEY]: neverExecuted,
      },
    },
    log,
  );
}
