/**
 * workflow-runner-item-verify
 *
 * The item loop's `verify_done` branch: wait for the commit/PR/merge automation and settle the
 * queue item from its verdict. Extracted from workflow-runner-item-loop.ts (file-size split).
 * Not responsible for the wait itself — see workflow-runner-verify-settle.ts.
 */
import type { QueueItem } from './workflow-queue';
import { waitForVerifyCompletion, deferVerifyItem } from './workflow-runner-verify-settle';
import {
  notifyParentOnSubtaskFailure,
  propagateSubtaskCompletion,
} from './workflow-runner-item-helpers';
import type { GuardedQueue } from './workflow-runner-queue-guard';
import type { ItemLoopDeps } from './workflow-runner-item-loop';
import type { ItemClaim } from './workflow-runner.types';

/** Everything one pass of the branch needs. */
export interface VerifyDoneContext {
  deps: ItemLoopDeps;
  item: QueueItem;
  queue: GuardedQueue;
  claim: ItemClaim;
  signal: AbortSignal;
  parentId: number | null;
}

/**
 * Settle one loop pass for a task sitting at verify_done.
 * Follow-up side effects run only when the item write applied (task 1618).
 *
 * @param ctx - Collaborators of this pass. / この周回の協調オブジェクト
 * @returns 'continue' to re-read the status, 'break' to leave the loop. / ループの次の動き
 */
export async function settleVerifyDone(ctx: VerifyDoneContext): Promise<'continue' | 'break'> {
  const { deps, item, queue, claim, signal, parentId } = ctx;
  // The async commit/PR/merge automation flips status→done (or bounces) after
  // verify.md lands; judging 'failed' first flashed a false "blocked" — wait.
  const settled = await waitForVerifyCompletion(item.taskId, signal, item.id, claim.claimedAt);
  if (settled === 'completed') {
    const applied = await queue.updateStatus(item.id, 'completed', {
      currentPhase: 'completed',
      result: JSON.stringify({ completedAt: new Date().toISOString() }),
    });
    if (applied) {
      deps.broadcastItemUpdate(item.id, item.taskId, 'workflow_completed', 'completed');
      propagateSubtaskCompletion(item.taskId, parentId);
    }
    return 'break';
  }
  // Left verify_done (e.g. self-repair bounce) — re-loop for the new phase.
  if (settled === 'moved') return 'continue';
  if (settled === 'deferred' || settled === 'held') {
    const applied = await deferVerifyItem(
      queue,
      item.id,
      settled === 'held' ? 'review_hold' : 'conflict_resolution_pending',
    );
    if (applied) {
      deps.broadcastItemUpdate(item.id, item.taskId, 'workflow_completed', 'verify_done');
    }
    return 'break';
  }
  if (settled === 'awaiting_ci') {
    // Task 1568: the scheduler already completed this item (`awaiting_ci`) and freed the
    // slot — only stop waiting; rewriting it would overwrite its completion record.
    deps.broadcastItemUpdate(item.id, item.taskId, 'workflow_completed', 'verify_done');
    return 'break';
  }
  // The grace window ended because auto-run was STOPPED, not because the
  // task failed — don't mark it failed; the stop path owns the outcome.
  if (signal.aborted) return 'break';
  // 'stuck': still verify_done after the grace window — a real, persistent
  // completion-gate failure, so surfacing it as failed is now correct.
  const applied = await queue.updateStatus(item.id, 'failed', {
    currentPhase: 'verify_done',
    errorMessage:
      'verify.md was saved, but the task did not pass the completion gate. Check commit/PR/merge automation results.',
  });
  if (applied) {
    deps.broadcastItemUpdate(item.id, item.taskId, 'execution_failed', 'verify_done');
    await notifyParentOnSubtaskFailure(item.taskId);
  }
  return 'break';
}
