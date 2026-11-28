/**
 * ci-repair-preempt-park
 *
 * Phase-boundary half of a red-CI preemption (task 1554): before a preempted
 * task dispatches its next phase, its queue item goes back to `queued` so the
 * priority-60 repair is dequeued first. The task keeps its workflowStatus and
 * its worktree is never touched, so it resumes from the same phase.
 * Not responsible for requesting the preemption (ci-repair-admission).
 */
import { getPreemptMark, updatePreemptState, type PreemptMark } from './ci-repair-preempt-state';
import { mergeResultJson, readItemResult } from './ci-repair-handoff';

type QueueStatusWriter = {
  updateStatus(
    id: number,
    status: string,
    extra?: { currentPhase?: string; result?: string },
  ): Promise<unknown>;
};

/**
 * The yield record merged into the queue item's existing `result`, so a restart still holds
 * the task without losing other keys (e.g. `repairResume`). Undefined when the stored
 * result cannot be read: an unread value is never overwritten.
 *
 * @param mark - In-memory mark / メモリ上の印
 * @param queueItemId - The yielding task's queue item / 譲るタスクの項目
 * @param phase - Phase it resumes at / 再開フェーズ
 * @param read - Reads the stored result (injectable) / 既存 result の読み取り
 * @returns JSON for WorkflowQueueItem.result, or undefined / result に書く JSON
 */
export async function yieldResult(
  mark: PreemptMark,
  queueItemId: number,
  phase: string,
  read: (id: number) => Promise<string | null | undefined> = readItemResult,
): Promise<string | undefined> {
  const stored = await read(queueItemId);
  if (stored === undefined) return undefined;
  return mergeResultJson(stored, {
    ciRepairYield: {
      repairTaskId: mark.repairTaskId,
      repairQueueItemId: mark.repairItemId,
      queueItemId,
      state: 'parked',
      phase,
    },
  });
}

/**
 * Requeue the item when its task was asked to yield to a CI repair.
 *
 * Uses only the in-memory mark and the queue write (no prisma), so runner tests
 * that mock the config barrel are unaffected. Fail-open: a write error lets
 * the item continue.
 *
 * @param queue - Queue service used to write the item's status. / キュー項目の書き込み先
 * @param item - The in-flight queue item. / 実行中のキュー項目
 * @param phase - The task's current workflowStatus, kept as currentPhase. / 現在のフェーズ
 * @param notify - Broadcast callback. / 通知コールバック
 * @returns true when the item was requeued and the loop must stop. / 戻したら true
 */
export async function parkItemIfPreemptedForCiRepair(
  queue: QueueStatusWriter,
  item: { id: number; taskId: number },
  phase: string,
  notify: (event: string, phase: string) => void,
  read?: (id: number) => Promise<string | null | undefined>,
): Promise<boolean> {
  const mark = getPreemptMark(item.taskId);
  if (mark?.state !== 'requested') return false;
  try {
    const result = await yieldResult(mark, item.id, phase, read);
    await queue.updateStatus(item.id, 'queued', {
      currentPhase: phase,
      ...(result ? { result } : {}),
    });
  } catch {
    return false;
  }
  updatePreemptState(item.taskId, 'parked');
  try {
    const { logCycleEvent } = await import('../../../observability');
    logCycleEvent('task.preempted_for_ci_repair', {
      theme: mark.themeId,
      task: item.taskId,
      via: 'boundary',
      repairTask: mark.repairTaskId,
      phase,
      msg: 'yielded the slot at a phase boundary so a red-CI repair runs first',
    });
  } catch {
    // Logging must never block the park.
  }
  notify('execution_requeued', phase);
  return true;
}

type RetryQueue = { retryIfPossible(itemId: number, reason?: string): Promise<boolean> };

/**
 * Retry a failed phase; when the task was asked to yield to a CI repair, a
 * retry that requeues the item is the phase boundary (task 1554, operator
 * decision 2026-11-27: the existing phase timeout and failure handling settle
 * the phase, nothing is force-stopped). The mark is set to `parked` BEFORE the
 * retry so the gate already holds the requeued item; a terminal outcome puts
 * the mark back (the item is no longer running, so admission clears it).
 *
 * @param queue - Queue service / キューサービス
 * @param item - The failed queue item / 失敗したキュー項目
 * @param reason - Failure reason / 失敗理由
 * @returns Whether the item was requeued for retry / 再試行に回したか
 */
export async function retryOrYield(
  queue: RetryQueue,
  item: { id: number; taskId: number },
  reason?: string,
): Promise<boolean> {
  const mark = getPreemptMark(item.taskId);
  if (mark?.state !== 'requested') return queue.retryIfPossible(item.id, reason);
  updatePreemptState(item.taskId, 'parked');
  let retried = false;
  try {
    retried = await queue.retryIfPossible(item.id, reason);
  } finally {
    if (!retried) updatePreemptState(item.taskId, 'requested');
  }
  // Persist the hold only while the item is still queued: an update after a concurrent stop
  // (cancelled) must never revive it, and an unreadable stored result is never overwritten.
  if (retried) await persistYieldIfQueued(mark, item.id).catch(() => {});
  try {
    const { logCycleEvent } = await import('../../../observability');
    logCycleEvent('task.preempted_for_ci_repair', {
      theme: mark.themeId,
      task: item.taskId,
      via: 'phase_failure_boundary',
      repairTask: mark.repairTaskId,
      msg: 'phase settled by the existing failure handling — slot yielded to the red-CI repair',
    });
  } catch {
    // Logging must never block the retry.
  }
  return retried;
}

async function persistYieldIfQueued(mark: PreemptMark, itemId: number): Promise<void> {
  const result = await yieldResult(mark, itemId, 'retry');
  if (!result) return;
  const { prisma } = await import('../../../../config');
  await prisma.workflowQueueItem.updateMany({
    where: { id: itemId, status: 'queued' },
    data: { result },
  });
}
