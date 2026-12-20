/**
 * workflow-runner-item-errors
 *
 * Error settlement of the runner's per-item loop: shutdown and cancellation requeue the item
 * without spending retry budget; any other error stops the phase's agents and retries or fails the
 * item. Extracted from workflow-runner.ts (file-size split); behaviour unchanged.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { QueueItem } from './workflow-queue';
import { isShutdownError } from '../agents/orchestrator/shutdown-error';
import { WorkflowStageTimeoutError } from './workflow-stage-limit';
import { ExecutionCancelledError } from '../agents/execution-cancelled-error';
import {
  notifyParentOnSubtaskFailure,
  stopFailedPhaseAgents,
} from './workflow-runner-item-helpers';
import { claimOf, handOffAfterAdvance } from './workflow-runner-item-claim';
import { guardQueueWrites } from './workflow-runner-queue-guard';
import type { ItemLoopDeps } from './workflow-runner-item-loop';
import type { ActiveExecution, ItemClaim } from './workflow-runner.types';
import { handleWallClockTimeoutFailure, type WallClockHaltDeps } from './wall-clock-repeat-halt';
import { breakWallClockStreak, isWallClockTimeoutError } from './wall-clock-streak';
import { handlePreparationTimeout, type PreparationHaltDeps } from './preparation-timeout-halt';

const log = createLogger('workflow-runner');

const REQUEUE_ANSWER_WAIT_MS = 5_000;
const REQUEUE_RETRY_MIN_MS = 1_000;
const REQUEUE_RETRY_MAX_MS = 30_000;

/**
 * Put an item whose preparation hung back in the queue, retrying until a write is answered:
 * nobody else would pick up a `running` item this runner has let go of. A write that fails and
 * one that stays unanswered are both followed by another attempt.
 * NOTE: one conditional statement instead of the claim transaction — that path reports a failed
 * write and a lost claim alike. The condition also makes an old attempt that lands late
 * harmless. A process restart ends the retries; startup recovery then owns the item.
 *
 * @returns Resolves once the first attempt is answered or overdue, so the runner slot is never
 *   held by a silent database. / 初回の応答か期限切れで解決
 */
function requeueStuckItem(
  claim: ItemClaim,
  taskId: number,
  currentPhase: string,
  errorMessage: string,
  onRequeued: () => void,
): Promise<void> {
  return new Promise((release) => {
    let answered = false;
    const write = async () =>
      prisma.workflowQueueItem.updateMany({
        where: { id: claim.itemId, status: 'running', startedAt: claim.claimedAt },
        data: { status: 'queued', currentPhase, errorMessage },
      });
    const attempt = (retryInMs: number): void => {
      if (answered) return;
      let followed = false;
      const follow = (reason: Record<string, unknown>): void => {
        release();
        if (followed || answered) return;
        followed = true;
        log.warn(
          { ...reason, itemId: claim.itemId, taskId, retryInMs },
          '[WorkflowRunner] Requeue after a stuck stage not confirmed — will retry',
        );
        const next = Math.min(retryInMs * 2, REQUEUE_RETRY_MAX_MS);
        setTimeout(() => attempt(next), retryInMs);
      };
      const overdue = setTimeout(
        () => follow({ unansweredMs: REQUEUE_ANSWER_WAIT_MS }),
        REQUEUE_ANSWER_WAIT_MS,
      );
      write().then(
        ({ count }) => {
          clearTimeout(overdue);
          // 0: handed back, taken again, or an earlier attempt landed — nothing left to do.
          answered = true;
          release();
          if (count === 1) onRequeued();
        },
        (err: unknown) => {
          clearTimeout(overdue);
          follow({ err });
        },
      );
    };
    attempt(REQUEUE_RETRY_MIN_MS);
  });
}

/**
 * The repeated-overrun check, bounded like the requeue write: a silent database must
 * not keep the runner slot. An overdue check counts as "not halted".
 */
function checkPreparationHalt(
  taskId: number,
  phase: string,
  error: WorkflowStageTimeoutError,
  deps: PreparationHaltDeps,
): Promise<{ halted: boolean }> {
  return new Promise((resolve) => {
    const overdue = setTimeout(() => resolve({ halted: false }), REQUEUE_ANSWER_WAIT_MS);
    void handlePreparationTimeout(
      { taskId, phase, stage: error.stage, elapsedMs: error.elapsedMs },
      deps,
    ).then((outcome) => {
      clearTimeout(overdue);
      resolve(outcome);
    });
  });
}

/** Cancel a halted item and let a split parent finalize. */
async function cancelHaltedItem(
  deps: ItemLoopDeps,
  queue: ReturnType<typeof guardQueueWrites>,
  item: QueueItem,
  currentPhase: string,
  errorMessage: string,
): Promise<void> {
  const applied = await queue.updateStatus(item.id, 'cancelled', { errorMessage, currentPhase });
  if (!applied) return;
  deps.broadcastItemUpdate(item.id, item.taskId, 'execution_failed', currentPhase);
  await notifyParentOnSubtaskFailure(item.taskId);
}

/**
 * Settle a queue item after its phase loop threw.
 *
 * @param deps - Runner collaborators. / ランナーの協調オブジェクト
 * @param item - The item whose loop threw. / 例外を出した項目
 * @param execution - Execution record (current phase for the broadcast). / 実行記録
 * @param error - The thrown value. / 例外
 * @param haltDeps - Test overrides for the repeat-timeout halt. / 時間切れ停止のテスト用差し替え
 * @param preparationDeps - Test overrides for the preparation halt. / 準備超過停止のテスト用差し替え
 */
export async function settleItemError(
  deps: ItemLoopDeps,
  item: QueueItem,
  execution: ActiveExecution,
  error: unknown,
  haltDeps: WallClockHaltDeps = {},
  preparationDeps: PreparationHaltDeps = {},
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

  // A preparation stage that never settled: not the task's fault, so no retry is spent. The
  // stage name and wait are kept in the item's errorMessage.
  if (error instanceof WorkflowStageTimeoutError) {
    log.error(
      { taskId: item.taskId, stage: error.stage, elapsedMs: error.elapsedMs },
      `[WorkflowRunner] Preparation stage stuck — requeuing: ${errorMsg}`,
    );
    // A second overrun in a row of the verify phase halts instead (task 1860).
    const { halted } = await checkPreparationHalt(
      item.taskId,
      execution.currentPhase,
      error,
      preparationDeps,
    );
    if (halted) {
      await cancelHaltedItem(deps, queue, item, execution.currentPhase, errorMsg);
      return;
    }
    await requeueStuckItem(claim, item.taskId, execution.currentPhase, errorMsg, () =>
      deps.broadcastItemUpdate(item.id, item.taskId, 'execution_error', execution.currentPhase),
    );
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
    // Task 2023: a throw inside the "no change" shortcut hands the task to the planner.
    const { requeueShortcutFailure } = await import('./no-change-shortcut/withdraw');
    const phase = execution.currentPhase;
    const requeued = () =>
      deps.broadcastItemUpdate(item.id, item.taskId, 'execution_requeued', 'research_done');
    const held = () => deps.broadcastItemUpdate(item.id, item.taskId, 'execution_failed', phase);
    if (await requeueShortcutFailure(queue, item, phase, requeued, held)) return;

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
        await cancelHaltedItem(deps, queue, item, execution.currentPhase, errorMsg);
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
