/**
 * Late-fail repair re-dispatch
 *
 * Makes sure a queue item can run the repair of a late failure. The generic
 * repair admission leaves a `running` CI-wait item untouched, which nothing
 * would execute. Not responsible for the bounce itself.
 */

import { prisma } from '../../../../../config';
import { createLogger } from '../../../../../config/logger';
import { withTaskLifecycleLock } from '../../../../../services/workflow/task-lifecycle-lock';
import { CI_WAIT_PHASE } from '../../../../../services/workflow/awaiting-ci';

const log = createLogger('routes:workflow:handlers:files');

const ACTIVE_ITEM_STATUSES = ['queued', 'running', 'waiting_approval'];

/**
 * Return a CI-wait item to the queue, or create one when none is active.
 * Idempotent; does nothing for a moved-on task or a stopped theme.
 *
 * @param taskId - Bounced task / 差し戻したタスク
 * @param entryStatus - Status the repair starts from / 修復の開始状態
 */
export async function requeueLateFailRepair(taskId: number, entryStatus: string): Promise<void> {
  const dispatch = await withTaskLifecycleLock(taskId, () =>
    prisma.$transaction(async (tx) => {
      const task = await tx.task.findUnique({
        where: { id: taskId },
        select: { status: true, workflowStatus: true, themeId: true },
      });
      if (!task || task.status !== 'in-progress' || task.workflowStatus !== entryStatus)
        return false;
      if (task.themeId !== null) {
        const run = await tx.themeAutoRun.findFirst({
          where: { themeId: task.themeId },
          select: { status: true },
        });
        if (run && ['paused', 'stopping'].includes(run.status)) return false;
      }
      await tx.workflowQueueItem.updateMany({
        where: { taskId, orchestraSessionId: null, status: 'running', currentPhase: CI_WAIT_PHASE },
        data: { status: 'queued', currentPhase: entryStatus, startedAt: null, result: null },
      });
      const active = await tx.workflowQueueItem.findFirst({
        where: { taskId, status: { in: ACTIVE_ITEM_STATUSES } },
        select: { id: true },
      });
      if (!active) {
        await tx.workflowQueueItem.create({
          data: {
            taskId,
            themeId: task.themeId,
            status: 'queued',
            currentPhase: entryStatus,
            priority: 50,
            dependencies: '[]',
          },
        });
      }
      return true;
    }),
  );
  if (!dispatch) {
    log.info({ taskId }, '[Workflow] Late-fail repair not re-dispatched');
    return;
  }
  const { WorkflowRunner } = await import('../../../../../services/workflow/workflow-runner');
  WorkflowRunner.getInstance().startProcessing();
}
