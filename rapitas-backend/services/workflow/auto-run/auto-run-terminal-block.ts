/**
 * auto-run-terminal-block
 *
 * Blocks the theme's current task after its queue item failed, recording the queue item's error
 * as the reason (task 1667; task 1597 was blocked here with no reason on record). Not responsible
 * for deciding whether the task should be blocked — auto-run-resolve-outcome does that.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';
import { writeBlockedTaskWithReason } from '../blocked-task-write';

const log = createLogger('theme-auto-run-scheduler');

/** Cause recorded when auto-run blocks a task whose queue item ended failed. */
export const AUTO_RUN_ITEM_FAILED_CAUSE = 'auto_run_item_failed';

/** Queue item fields copied into the reason row. */
export interface TerminalQueueItem {
  id: number;
  status: string;
  currentPhase: string | null;
  errorMessage: string | null;
}

/** Input of `blockFailedCurrentTask`. */
export interface FailedCurrentTaskInput {
  /** Theme being advanced. / テーマID */
  themeId: number;
  /** Task to block. / ブロックするタスク */
  taskId: number;
  /** Task status the decision was made on; the write is skipped if it moved. / 判断時の状態 */
  status: string;
  /** workflowStatus the decision was made on; the write is skipped if it moved. / 判断時の段階 */
  workflowStatus: string | null;
  /** The terminal queue item, when one exists. / 終端のキュー項目 */
  terminalItem: TerminalQueueItem | null;
  /** Reason text (the item's error, or the generic fallback). / 理由の本文 */
  errMsg: string;
}

/**
 * Block the failed current task and record the reason in the same transaction. Never throws.
 *
 * @param prisma - Client that can open a transaction / トランザクションを開けるクライアント
 * @param input - Task, decision snapshot and reason / タスク・判断時の状態・理由
 * @returns True when the hold and its reason row were written / ブロックと理由が書けたか
 */
export async function blockFailedCurrentTask(
  prisma: Pick<PrismaClient, '$transaction'>,
  input: FailedCurrentTaskInput,
): Promise<boolean> {
  const { themeId, taskId, status, workflowStatus, terminalItem, errMsg } = input;
  // An empty queue error passes the caller's `??` fallback; the hold still needs a reason.
  const reason = errMsg.trim() ? errMsg : `Task ${taskId} failed or was blocked`;
  try {
    await writeBlockedTaskWithReason(prisma, {
      taskId,
      cause: AUTO_RUN_ITEM_FAILED_CAUSE,
      reason,
      actor: 'system',
      phase: 'auto_run',
      source: 'auto-run-resolve-outcome',
      metadata: {
        themeId,
        queueItemId: terminalItem?.id ?? null,
        queueItemStatus: terminalItem?.status ?? null,
        queueItemPhase: terminalItem?.currentPhase ?? null,
        errorMessage: terminalItem?.errorMessage ?? null,
      },
      // Status too: a hold written by another path after the snapshot must not get a second row.
      expected: { status, workflowStatus },
    });
    return true;
  } catch (err) {
    log.error(
      { taskId, themeId, cause: AUTO_RUN_ITEM_FAILED_CAUSE, err },
      `[ThemeAutoRunScheduler] Failed to block task ${taskId} with its reason — task left unblocked`,
    );
    return false;
  }
}
