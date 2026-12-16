/**
 * cancelled-question-repair
 *
 * One-shot boot repair for cancelled tasks that still show `awaiting_question`
 * (tasks 1353, 1832, 1906). Goes through the same function as the cancel write.
 * Not responsible for other leftover workflow statuses of cancelled tasks.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import type { Prisma } from '../../generated/prisma-postgres';
import { closeQuestionForCancelledTask } from './cancelled-question-close';

const log = createLogger('cancelled-question-repair');

/** The slice of the Prisma client the repair needs. */
export type RepairClient = {
  task: { findMany: (args: Prisma.TaskFindManyArgs) => Promise<{ id: number }[]> };
  $transaction: <T>(run: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
};

/**
 * Close the question of every cancelled task still marked `awaiting_question`.
 *
 * Idempotent: a repaired row no longer matches, so the next run returns 0.
 * Never throws; a failure is logged and retried on the next boot.
 *
 * @param db - Client, injectable for tests / クライアント
 * @returns Rows repaired / 修復した件数
 */
export async function repairCancelledQuestions(
  db: RepairClient = prisma as unknown as RepairClient,
): Promise<number> {
  try {
    const rows = await db.task.findMany({
      where: { status: 'cancelled', workflowStatus: 'awaiting_question' },
      select: { id: true },
    });
    let repaired = 0;
    for (const { id } of rows) {
      try {
        if (await db.$transaction((tx) => closeQuestionForCancelledTask(tx, id))) repaired++;
      } catch (err) {
        // One bad row must not strand the rest; it is retried on the next boot.
        log.warn({ err, taskId: id }, 'Could not close the question of a cancelled task');
      }
    }
    if (repaired > 0) log.info({ repaired }, 'Closed questions of cancelled tasks');
    return repaired;
  } catch (err) {
    log.warn({ err }, 'Cancelled question repair failed; retried on next boot');
    return 0;
  }
}
