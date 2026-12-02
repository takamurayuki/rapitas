/**
 * recheck-passed
 *
 * Writes the `parallel_recheck_passed` row that consumes a re-check mark
 * (task 1572; moved out of recheck-gate for task 1594 so a manual execution can
 * consume the mark right before the launch). Not responsible for judging.
 */
import { createLogger } from '../../../../../config/logger';
import type { WorkflowStatus } from '../../../workflow-types';
import { RECHECK_PASSED_CAUSE } from './recheck-state';

const log = createLogger('workflow:parallel-recheck');

/**
 * Consume the task's mark. A failed write is only logged: the mark stays
 * pending, so the next advance simply re-checks.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Re-checked task / 確かめ直したタスク
 * @param currentStatus - Workflow status of the row / 記録するステータス
 * @param comparedTaskIds - Tasks it was compared with / 比較した相手
 */
export async function writeRecheckPassed(
  prisma: unknown,
  taskId: number,
  currentStatus: WorkflowStatus,
  comparedTaskIds: number[],
): Promise<void> {
  const model = (prisma as { workflowTransition?: { create?: (a: unknown) => Promise<unknown> } })
    .workflowTransition;
  try {
    if (typeof model?.create !== 'function') throw new Error('workflowTransition.create missing');
    await model.create({
      data: {
        taskId,
        fromStatus: currentStatus,
        toStatus: currentStatus,
        actor: 'system',
        cause: RECHECK_PASSED_CAUSE,
        metadata: JSON.stringify({ comparedTaskIds }),
      },
    });
  } catch (err) {
    log.warn({ err, taskId }, '[parallel-recheck] passed row write failed');
  }
}
