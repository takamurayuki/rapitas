/**
 * interrupted-publication
 *
 * Hands a task whose commit/PR pipeline was cut off (a restart or crash after the
 * person confirmed the screen) to the PR-only retry. That pipeline runs in memory
 * with no execution and no queue item, so nothing else resumes it. Not responsible
 * for publishing (blocked-pr-retry-recovery.ts) or for finding the stale task.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { blockTaskOrRecordReason } from '../blocked-write-support';
import { SCREEN_MOCK_CAUSES } from '../screen-mock/screen-mock-question';
import { ANOMALY_CAUSES } from '../process-retro/retro-evidence';

const log = createLogger('workflow-reconciler');

/**
 * Hold the task as `verify_pr_not_created` when its publication never finished.
 *
 * @param task - Stale in-progress task with no live execution or queue item / 停滞タスク
 * @returns True when the task was handed over; false leaves it to the caller / 引き渡したら true
 */
export async function holdInterruptedPublication(task: {
  id: number;
  workflowStatus: string | null;
}): Promise<boolean> {
  if (task.workflowStatus !== 'verify_done') return false;
  // The pipeline writes a row however it ends, so a confirmation that is still the
  // newest row means it did not end.
  const latest = await prisma.workflowTransition
    .findFirst({
      // NOTE: A refused save changes nothing, yet as the newest row it hid the confirmation
      // and sent task 2316 to an orphan requeue (a full redo) instead of the PR-only retry.
      where: { taskId: task.id, cause: { notIn: [...ANOMALY_CAUSES] } },
      orderBy: { id: 'desc' },
      select: { cause: true },
    })
    .catch(() => null);
  if (latest?.cause !== SCREEN_MOCK_CAUSES.resultConfirmed) return false;
  return blockTaskOrRecordReason(
    prisma,
    {
      taskId: task.id,
      cause: 'verify_pr_not_created',
      reason: 'publication_interrupted',
      actor: 'system',
      phase: 'verify',
      source: 'workflow-reconciler-requeue',
      rowStatus: { fromStatus: 'verify_done', toStatus: 'verify_done' },
      metadata: { latestCause: latest.cause },
    },
    log,
  );
}
