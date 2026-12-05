/**
 * auto-merge hold status
 *
 * Reads the workflowStatus an auto-merge hold / re-run / skip record must carry,
 * so a task that has not finished is never logged as completed. NOT responsible
 * for writing the record, nor for records of a real completion.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';

const log = createLogger('workflow:auto-merge-hold-status');

/** Written when the status cannot be established; matches no workflow stage. */
export const UNKNOWN_HOLD_STATUS = 'unknown';

/**
 * Read the task's current workflowStatus for a hold record.
 *
 * Never throws: the retry and re-run budgets count these rows, so a failed read
 * must not stop the row from being written.
 *
 * @param taskId - Task the record belongs to. / 記録対象のタスク
 * @returns The status, or `unknown` when unreadable or unset. / 状態、読めなければ unknown
 */
export async function readHoldStatus(taskId: number): Promise<string> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true },
    });
    return task?.workflowStatus || UNKNOWN_HOLD_STATUS;
  } catch (err) {
    log.warn({ err, taskId }, '[auto-merge] Could not read workflowStatus for a hold record');
    return UNKNOWN_HOLD_STATUS;
  }
}
