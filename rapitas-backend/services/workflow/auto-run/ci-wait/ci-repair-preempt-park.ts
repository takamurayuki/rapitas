/**
 * ci-repair-preempt-park
 *
 * Phase-boundary half of a red-CI preemption (task 1554): before a preempted
 * task dispatches its next phase, its queue item goes back to `queued` so the
 * priority-60 repair is dequeued first. The task keeps its workflowStatus and
 * its worktree is never touched, so it resumes from the same phase.
 * Not responsible for requesting the preemption (ci-repair-admission).
 */
import { getPreemptMark, updatePreemptState } from './ci-repair-preempt-state';

type QueueStatusWriter = {
  updateStatus(id: number, status: string, extra?: { currentPhase?: string }): Promise<unknown>;
};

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
): Promise<boolean> {
  const mark = getPreemptMark(item.taskId);
  if (mark?.state !== 'requested') return false;
  try {
    await queue.updateStatus(item.id, 'queued', { currentPhase: phase });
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
