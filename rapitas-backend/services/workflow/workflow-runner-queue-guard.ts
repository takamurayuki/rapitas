/**
 * workflow-runner-queue-guard
 *
 * The queue writer the runner uses for its own item: every write is applied only while the item is
 * still under the runner's claim (tasks 1568, 1618), and reports whether it was applied so the
 * caller can skip the follow-up side effects. Not responsible for the claim itself —
 * see workflow-runner-item-claim.ts.
 */
import { createLogger } from '../../config/logger';
import type { WorkflowQueueService } from './workflow-queue';
import { CI_WAIT_PHASE } from './awaiting-ci';
import { hasTransactions, runIfOwned, taskParkedForCi } from './workflow-runner-item-claim';
import type { ItemClaim } from './workflow-runner.types';
import type { ClaimTx } from './workflow-runner-item-claim';

const log = createLogger('workflow-runner');

/**
 * `retried`: back to `queued`. `not_retried`: still ours, no retry (failed or cancelled).
 * `superseded`: not ours any more, nothing written.
 */
export type RetryOutcome = 'retried' | 'not_retried' | 'superseded';

/** Queue writes the item loop uses, each skipped once the item is no longer ours. */
export interface GuardedQueue {
  /** Resolves false when the write was skipped. */
  updateStatus: (
    id: number,
    status: string,
    extra?: { currentPhase?: string; errorMessage?: string; result?: string },
  ) => Promise<boolean>;
  retryIfPossible: (id: number, reason?: string) => Promise<RetryOutcome>;
}

/**
 * Column values {@link WorkflowQueueService.updateStatus} writes for a status change.
 * NOTE: Mirrors that method (workflow-queue.ts) so the write can run inside the claim's
 * transaction; keep the two in step.
 */
function statusData(
  status: string,
  extra?: { currentPhase?: string; errorMessage?: string; result?: string },
): Record<string, unknown> {
  const data: Record<string, unknown> = { status };
  if (extra?.currentPhase) data.currentPhase = extra.currentPhase;
  if (extra?.errorMessage) data.errorMessage = extra.errorMessage;
  if (extra?.result) data.result = extra.result;
  if (status === 'completed' || status === 'failed' || status === 'cancelled') {
    data.completedAt = new Date();
  }
  return data;
}

/**
 * An approval wait for a task that already waits for an answer becomes a requeue (task 1870).
 * NOTE: Must run inside the claim's transaction: the claim wrote the task row first, so a
 * question park either committed before this read or moves the item after our write.
 */
async function writableData(
  tx: ClaimTx,
  taskId: number,
  status: string,
  extra?: Parameters<typeof statusData>[1],
): Promise<Record<string, unknown>> {
  if (status === 'waiting_approval') {
    const task = await tx.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true },
    });
    if (task?.workflowStatus === 'awaiting_question') {
      return statusData('queued', { currentPhase: 'awaiting_question' });
    }
  }
  return statusData(status, extra);
}

/**
 * Wrap the queue so item writes are skipped after a hand-back or a re-claim.
 *
 * @param queue - The real queue service / キューサービス
 * @param claim - The runner's claim on its item / 実行役の取得
 * @param taskId - Its task / タスクID
 * @param currentPhase - Phase the loop is on, used when a write names none / 現在のフェーズ
 * @returns A guarded writer that reports whether each write applied / ガード付きの書き込み
 */
export function guardQueueWrites(
  queue: WorkflowQueueService,
  claim: ItemClaim,
  taskId: number,
  currentPhase: () => string,
): GuardedQueue {
  return {
    updateStatus: async (id, status, extra) => {
      // NOTE: Only a test double lacks transactions (see runIfOwned).
      if (!hasTransactions()) {
        await queue.updateStatus(id, status, extra);
        return true;
      }
      const progress = status === 'running';
      const r = await runIfOwned(
        claim,
        taskId,
        progress ? null : (extra?.currentPhase ?? currentPhase()),
        async () => null,
        progress,
        async (tx) => {
          await tx.workflowQueueItem.update({
            where: { id },
            data: (await writableData(tx, taskId, status, extra)) as never,
          });
          // The advance that just ended may have parked the task for CI while the item was held
          // as `advancing` (the hold could not move it): the runner hands it over itself, in this
          // same transaction, so the scheduler can release it.
          if (progress && (await taskParkedForCi(tx, taskId))) {
            await tx.workflowQueueItem.update({
              where: { id },
              data: { currentPhase: CI_WAIT_PHASE },
            });
          }
        },
      );
      return r.ran;
    },
    retryIfPossible: async (id, reason) => {
      if (!hasTransactions()) {
        return (await queue.retryIfPossible(id, reason)) ? 'retried' : 'not_retried';
      }
      let taken = false;
      const r = await runIfOwned(claim, taskId, currentPhase(), () =>
        queue.retryIfPossible(id, reason, {
          startedAt: claim.claimedAt,
          onSuperseded: () => {
            taken = true;
          },
        }),
      );
      if (!r.ran || taken) {
        log.info({ itemId: id, taskId }, '[WorkflowRunner] Retry skipped — item is not ours');
        return 'superseded';
      }
      return r.value ? 'retried' : 'not_retried';
    },
  };
}
