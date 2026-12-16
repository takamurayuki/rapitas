/**
 * cancelled-question-close
 *
 * Closes the unanswered question of a task that was cancelled, so it no longer
 * reads as waiting for an answer. One function serves both the cancel write
 * (task-status-write) and the boot-time repair (cancelled-question-repair).
 * Not responsible for deciding when to cancel or for any other terminal status.
 */
import type { Prisma } from '../../generated/prisma-postgres';

/**
 * Close the question of a cancelled task that still shows `awaiting_question`.
 *
 * The check and the write are one conditional update, so an answer that moved
 * the task on first leaves this a no-op, and a second call finds nothing to do.
 *
 * @param tx - Transaction client (or the plain client) / トランザクションのクライアント
 * @param taskId - Task to close the question of / 対象タスクID
 * @returns true when the task was waiting and has been closed / 閉じたら true
 */
export async function closeQuestionForCancelledTask(
  tx: Prisma.TransactionClient,
  taskId: number,
): Promise<boolean> {
  // NOTE: No WorkflowTransition row is written: its toStatus is required and a cancelled task
  // has no workflow status to record, and a stray row would feed readers of the latest transition.
  // The archived question version is the record.
  const closed = await tx.task.updateMany({
    where: { id: taskId, status: 'cancelled', workflowStatus: 'awaiting_question' },
    data: { workflowStatus: null },
  });
  if (closed.count === 0) return false;
  // NOTE: Archived inline rather than via workflow-file-utils: that module pulls the whole
  // workflow graph and many tests mock it whole, which would hide this function's wiring.
  // The content stays in WorkflowFileVersion, so the question is closed, not lost.
  const question = await tx.workflowFile.findUnique({
    where: { taskId_fileType: { taskId, fileType: 'question' } },
  });
  if (question) {
    const { content, sha256, sizeBytes } = question;
    await tx.workflowFileVersion.create({
      data: { taskId, fileType: 'question', content, sha256, sizeBytes },
    });
    await tx.workflowFile.delete({ where: { taskId_fileType: { taskId, fileType: 'question' } } });
  }
  return true;
}
