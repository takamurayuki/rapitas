/**
 * blocked-pr-retry-linked
 *
 * The PR-already-linked branch of the blocked-task PR retry: hold for the required merge, or
 * complete in place. Split out of blocked-pr-retry-recovery.ts (file-size limit). Not
 * responsible for publishing or for the verifier check, which the caller runs first.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { recordTransition } from './transition-recorder';
import { recordCompletionOutcome } from './completion-outcome';
import { isAwaitingRequiredMerge } from './verify-settle-artifact-recovery';
import { holdForRequiredMerge } from './required-merge-hold';
import type { BlockedPrRecoveryOutcome } from './blocked-pr-retry-recovery';

const log = createLogger('workflow:blocked-pr-retry-recovery');

/**
 * Settle a blocked task whose PR already exists.
 *
 * @param taskId - Blocked task / 対象タスク
 * @param canRevive - The stop/armed check before lifting a blocked row / 復帰可否の判定
 * @returns The recovery outcome / 結果種別
 */
export async function settleLinkedPrRetry(
  taskId: number,
  canRevive: (taskId: number) => Promise<boolean>,
): Promise<BlockedPrRecoveryOutcome> {
  // A requested auto-merge is not satisfied by the PR merely existing — the
  // watcher must confirm GitHub merged it, so this path must NOT complete the
  // task (task 895). holdForRequiredMerge's DEFAULT set excludes `blocked` on
  // purpose (a `blocked` row can be stop-derived) — canReviveBlockedPrRetry
  // re-confirms the theme/execution are not stopped before this recovery is
  // allowed to widen that set for THIS task. A decline here is reported as
  // `declined_stopped`, NOT the same `false`/`failed` a genuine PR-creation
  // failure gets — collapsing them previously let the caller's blind full
  // reset re-dispatch a new execution over a stopped task (task 895 verifier
  // finding, 2nd repair round).
  if (await isAwaitingRequiredMerge(taskId).catch(() => true)) {
    if (!(await canRevive(taskId))) {
      log.info(
        { taskId },
        '[blocked-pr-retry-recovery] Required-merge hold skipped — block is stop-derived or the task already moved on',
      );
      return 'declined_stopped';
    }
    const held = await holdForRequiredMerge({
      taskId,
      fromStatus: 'verify_done',
      source: 'blocked-pr-retry-recovery',
      fromStatusIn: ['blocked'],
      metadata: { lightweightRetry: true, reason: 'PR already linked' },
    });
    if (!held) {
      log.warn(
        { taskId },
        '[blocked-pr-retry-recovery] Required-merge hold CAS lost — task moved on concurrently, not claiming recovery',
      );
      return 'cas_lost';
    }
    return 'held';
  }
  const completed = await prisma.task
    .updateMany({
      where: { id: taskId, workflowStatus: 'verify_done' },
      data: { status: 'done', workflowStatus: 'completed', completedAt: new Date() },
    })
    .catch(() => ({ count: 0 }));
  if (completed.count > 0) {
    void recordCompletionOutcome(taskId);
    await recordTransition({
      taskId,
      fromStatus: 'verify_done',
      toStatus: 'completed',
      actor: 'system',
      cause: 'verify_passed',
      phase: 'verify',
      metadata: { lightweightRetry: true, reason: 'PR already linked' },
    });
    log.info({ taskId }, '[blocked-pr-retry-recovery] PR already linked — completed in place');
  }
  return 'completed';
}
