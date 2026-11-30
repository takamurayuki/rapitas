/**
 * workflow-api-executor-finalize
 *
 * The API path's terminal execution write. Not responsible for session rows or
 * task status.
 */
import { prisma } from '../../config';

/**
 * Write an execution's terminal state AND record it in the learning ledger.
 *
 * The API path's completed and failed writes go through here (a cancelled run is
 * written directly by the executor). That path updates the execution row itself
 * and never calls `saveExecutionResult`, so a bare update
 * leaves the run absent from `WorkflowLearningRecord` — an outcome that happened
 * but was never learned from.
 *
 * @param executionId - Execution reaching its terminal state. / 終端に達する実行ID
 * @param status - Terminal status to write. / 書き込む終端ステータス
 * @param data - Additional columns to write alongside it. / 併せて書き込む列
 */
export async function finalizeExecution(
  executionId: number,
  status: 'completed' | 'failed',
  data: Record<string, unknown>,
): Promise<void> {
  await prisma.agentExecution.update({ where: { id: executionId }, data: { status, ...data } });
  try {
    const { recordExecutionOutcome } = await import('../self-learning/workflow-learning-recorder');
    await recordExecutionOutcome(prisma as never, executionId, status);
  } catch {
    // Ledger bookkeeping must never fail the run it is describing.
  }
}
