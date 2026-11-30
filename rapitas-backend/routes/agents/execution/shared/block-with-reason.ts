/**
 * execution/block-with-reason
 *
 * Blocks a task from a post-execution path and records why. Never throws, so the caller's
 * session bookkeeping still runs; not responsible for deciding whether to block.
 */
import { prisma } from '../../../../config/database';
import { createLogger } from '../../../../config/logger';
import { writeBlockedTaskWithReason } from '../../../../services/workflow/blocked-task-write';

const log = createLogger('routes:agent-execution:block-with-reason');

/** One post-execution hold. */
export interface ExecutionBlockInput {
  /** Task to block. / ブロックするタスク */
  taskId: number;
  /** Session whose run led to the hold. / 関係するセッション */
  sessionId: number;
  /** Row cause (blocked-write-causes). / 原因コード */
  cause: string;
  /** Which check or decision stopped the task. / 停止理由 */
  reason: string;
  /** Workflow phase of the decision. / 判断の段階 */
  phase: 'implement' | 'research';
  /** Module that decided. / 判断した経路 */
  source: string;
}

/**
 * Write the hold and its reason row in one transaction.
 *
 * @param input - Task, cause and reason / タスク・原因・理由
 * @returns True when both were written; false (logged) when neither was / 書けたら true
 */
export async function blockWithReason(input: ExecutionBlockInput): Promise<boolean> {
  const { sessionId, ...hold } = input;
  try {
    await writeBlockedTaskWithReason(prisma, {
      ...hold,
      actor: 'system',
      metadata: { sessionId },
    });
    return true;
  } catch (err) {
    log.error(
      { err, taskId: input.taskId, cause: input.cause },
      `[API] Failed to block task ${input.taskId} with its reason — task left unblocked`,
    );
    return false;
  }
}
