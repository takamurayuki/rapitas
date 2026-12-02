/**
 * workflow-runner-item-errors
 *
 * Error settlement of the runner's per-item loop: shutdown and cancellation requeue the item
 * without spending retry budget; any other error stops the phase's agents and retries or fails the
 * item. Extracted from workflow-runner.ts (file-size split); behaviour unchanged.
 */
import { createLogger } from '../../config/logger';
import type { QueueItem } from './workflow-queue';
import { isShutdownError } from '../agents/orchestrator/shutdown-error';
import { ExecutionCancelledError } from '../agents/execution-cancelled-error';
import {
  notifyParentOnSubtaskFailure,
  stopFailedPhaseAgents,
} from './workflow-runner-item-helpers';
import { claimOf, handOffAfterAdvance } from './workflow-runner-item-claim';
import { guardQueueWrites } from './workflow-runner-queue-guard';
import type { ItemLoopDeps } from './workflow-runner-item-loop';
import type { ActiveExecution } from './workflow-runner.types';
import { handleWallClockTimeoutFailure, type WallClockHaltDeps } from './wall-clock-repeat-halt';
import { breakWallClockStreak, isWallClockTimeoutError } from './wall-clock-streak';

const log = createLogger('workflow-runner');

/**
 * Settle a queue item after its phase loop threw.
 *
 * @param deps - Runner collaborators. / ランナーの協調オブジェクト
 * @param item - The item whose loop threw. / 例外を出した項目
 * @param execution - Execution record (current phase for the broadcast). / 実行記録
 * @param error - The thrown value. / 例外
 * @param haltDeps - Test overrides for the repeat-timeout halt. / 時間切れ停止のテスト用差し替え
 */
export async function settleItemError(
  deps: ItemLoopDeps,
  item: QueueItem,
  execution: ActiveExecution,
  error: unknown,
  haltDeps: WallClockHaltDeps = {},
): Promise<void> {
  const errorMsg = error instanceof Error ? error.message : String(error);
  // Tasks 1568/1618: an item handed back or taken again is never rewritten by the runner that
  // lost it, and none of the follow-up side effects run for it.
  const claim = claimOf(item);
  const queue = guardQueueWrites(deps.queue, claim, item.taskId, () => execution.currentPhase);

  // NOTE: Shutdown errors are graceful interruptions — requeue without consuming retry budget.
  // Mirrors stopProcessing() at line 99 which also uses updateStatus(..., 'queued', ...).
  if (isShutdownError(error)) {
    log.warn(`[WorkflowRunner] Task ${item.taskId} interrupted by shutdown — requeued`);
    // A write that throws leaves ownership unknown: broadcast as before.
    let applied = true;
    try {
      applied = await queue.updateStatus(item.id, 'queued', {
        errorMessage: 'Shutdown - returned to queue',
      });
    } catch (requeueError) {
      log.warn(
        { err: requeueError },
        `[WorkflowRunner] Failed to requeue item ${item.id} after shutdown`,
      );
    }
    if (applied) {
      deps.broadcastItemUpdate(item.id, item.taskId, 'execution_error', execution.currentPhase);
    }
    return;
  }

  // NOTE: ExecutionCancelledError signals an intentional lock-ownership revocation
  // (e.g. a manual stop/reset), not a failure. Every other catch site for this error
  // (plan-auto-approve.ts, resume-completion.ts, execution-persistence.ts,
  // execution-resume.ts, manual-execution-settlement.ts) treats it as a graceful
  // interruption; this runner previously fell through to the generic ERROR + retry
  // path, which could consume retry budget on repeated stops and eventually mark the
  // task 'failed'. Mirror the shutdown-error handling above.
  if (error instanceof ExecutionCancelledError) {
    log.warn(`[WorkflowRunner] Task ${item.taskId} cancelled — requeued: ${errorMsg}`);
    let applied = true;
    try {
      applied = await queue.updateStatus(item.id, 'queued', {
        errorMessage: 'Shutdown - returned to queue',
      });
    } catch (requeueError) {
      log.warn(
        { err: requeueError },
        `[WorkflowRunner] Failed to requeue item ${item.id} after cancellation`,
      );
    }
    if (applied) {
      deps.broadcastItemUpdate(item.id, item.taskId, 'execution_error', execution.currentPhase);
    }
    return;
  }

  log.error(`[WorkflowRunner] Execution error for task ${item.taskId}: ${errorMsg}`);

  if (await handOffAfterAdvance(claim, item.taskId)) return;

  await stopFailedPhaseAgents(item.taskId, errorMsg);

  try {
    // Task 1715: the runner's phase timeout arrives here, not as a failed result.
    if (isWallClockTimeoutError(errorMsg)) {
      const startedAt = item.startedAt ? new Date(item.startedAt).getTime() : null;
      const { halted } = await handleWallClockTimeoutFailure(
        {
          taskId: item.taskId,
          phase: execution.currentPhase,
          error: errorMsg,
          durationMs: startedAt == null ? null : Math.max(0, Date.now() - startedAt),
        },
        haltDeps,
      );
      if (halted) {
        const applied = await queue.updateStatus(item.id, 'cancelled', {
          errorMessage: errorMsg,
          currentPhase: execution.currentPhase,
        });
        if (applied) {
          deps.broadcastItemUpdate(
            item.id,
            item.taskId,
            'execution_failed',
            execution.currentPhase,
          );
          await notifyParentOnSubtaskFailure(item.taskId);
        }
        return;
      }
    } else {
      await breakWallClockStreak(item.taskId, execution.currentPhase, haltDeps.prisma);
    }
    const outcome = await queue.retryIfPossible(item.id, errorMsg);
    if (outcome === 'superseded') return;
    if (outcome === 'not_retried') {
      // NOTE: A retry-exhausted item is already `failed`, so this write is skipped; the parent
      // must still be told, which is why the outcome (not the write) decides.
      await queue.updateStatus(item.id, 'failed', { errorMessage: errorMsg });
      // Terminal failure (no retry left) — let a split parent finalize.
      await notifyParentOnSubtaskFailure(item.taskId);
    }
  } catch (retryError) {
    log.error({ err: retryError }, `[WorkflowRunner] Failed to retry/fail item ${item.id}`);
  }
  deps.broadcastItemUpdate(item.id, item.taskId, 'execution_error', execution.currentPhase);
}
