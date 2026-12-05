/** テーマ枠とキュー項目の取得を直列化トランザクションで確定する。 */
import { prisma } from '../../config';
import type { WorkflowQueueItem } from '../../generated/prisma-postgres';
import { logCycleEvent } from '../observability';
import { isOverlapHeld } from './workflow-orchestrator-overlap-guard';
import { isQueueThemeRunning } from './queue-theme-guard';
import { claimStillAllowed, type ClaimDecision } from './queue-dequeue-candidate-decision';
import {
  canAcquireRepairQueue,
  clearAcquiredRepairReceipt,
  hasUnfinishedCiDependency,
} from './repair-queue-acquire';
import {
  CI_REPAIR_PRIORITY,
  pendingRepairs,
  withReservationTransaction,
} from './auto-run/ci-wait/ci-repair-admission';
import { admissionOf, readQueueResult, yieldOf } from './auto-run/ci-wait/ci-repair-handoff';
import {
  logRepairAcquisition,
  prepareRepairAcquisition,
} from './auto-run/ci-wait/ci-repair-preempt-park';
import { resolveThemeSlot } from './auto-run/parallel/slot/theme-slot-policy';
import { isParkedResult } from './auto-run/parallel/parked-mark';
import type { WorkflowQueueItemRow } from './workflow-queue.types';

/**
 * Emits `task.dequeue_skipped` only for a candidate currently held by the
 * implementer overlap guard (task 954). Ungated candidates skip silently as
 * before — logging every dependency/sibling wait would flood cycle-log with
 * ordinary scheduling noise unrelated to the overlap-hold investigation.
 */
export function noteDequeueSkipIfOverlapHeld(
  taskId: number,
  reason:
    | 'dependency_incomplete'
    | 'theme_not_running'
    | 'sibling_active'
    | 'sibling_earlier_pending'
    | 'repair_admission_denied',
): void {
  if (!isOverlapHeld(taskId)) return;
  logCycleEvent('task.dequeue_skipped', {
    task: taskId,
    reason,
    msg: 'overlap-held candidate skipped this dequeue pass',
  });
}

type QueueSnapshot = WorkflowQueueItemRow & Partial<Pick<WorkflowQueueItem, 'themeId' | 'result'>>;

/** 取得トランザクションへ渡す候補の手掛かり。受付や在籍の証明には使わない。 */
export function mayNeedCiRepairReservation(item: QueueSnapshot): boolean {
  return (
    item.themeId != null &&
    (item.priority === CI_REPAIR_PRIORITY ||
      (item.result != null && /"ciRepair(?:Admission|Yield|Continuation)"/.test(item.result)))
  );
}

class ThemeSlotUnconfirmed extends Error {}

function hasPreparedCiRepairReservation(item: WorkflowQueueItem): boolean {
  const continuation = readQueueResult(item.result).ciRepairContinuation as
    | { phase?: unknown; transitionId?: unknown }
    | undefined;
  return (
    admissionOf(item)?.state === 'active' ||
    yieldOf(item)?.state === 'resuming' ||
    (typeof continuation?.phase === 'string' && Number.isSafeInteger(continuation.transitionId))
  );
}

export async function acquireDequeueCandidate(
  candidate: QueueSnapshot,
  deps: number[],
  maxConcurrency: number,
  awaitingThemeSlot: boolean,
  decision: ClaimDecision,
): Promise<WorkflowQueueItem | null> {
  const acquired = await withReservationTransaction(prisma, async (tx) => {
    // Re-check status (another worker may have acquired it)
    let current = await tx.workflowQueueItem.findUnique({
      where: { id: candidate.id },
    });
    if (!current || current.status !== 'queued') {
      return null; // Already acquired by another worker
    }
    // Task 1600: re-read inside the transaction — a park may have landed after the candidate list
    // was read. Checked before the repair admission, which would cancel a non-receipt result.
    if (isParkedResult(current.result)) return null;
    // The verdict read before the transaction is stale if the task was excluded or changed since.
    if (!(await claimStillAllowed(tx, candidate.taskId, decision))) return null;
    if (!(await canAcquireRepairQueue(tx, current))) {
      // Overlap-held tasks never write a repair receipt (task 954: this
      // admission check is orthogonal to guardImplementOverlap), so
      // cancelling here would permanently stop a candidate the overlap
      // guard still expects to re-evaluate. Leave it 'queued' instead.
      if (isOverlapHeld(candidate.taskId)) {
        noteDequeueSkipIfOverlapHeld(candidate.taskId, 'repair_admission_denied');
        return null;
      }
      await tx.workflowQueueItem.update({
        where: { id: current.id },
        data: {
          status: 'cancelled',
          completedAt: new Date(),
          errorMessage: 'Repair admission expired or was stopped before dispatch',
        },
      });
      return null;
    }
    // Only a receipt just validated against the current task/execution/stop
    // can continue a single task while the theme scheduler is disabled.
    const validatedRepair = clearAcquiredRepairReceipt(current.result) !== current.result;
    if (awaitingThemeSlot && !mayNeedCiRepairReservation(current)) return null;
    if (
      !admissionOf(current) &&
      !(await isQueueThemeRunning(candidate.taskId, tx, validatedRepair))
    ) {
      // 旧形式でも有効な自動実行テーマの修正なら、idle の間に枠を予約できる。
      const recovered =
        current.priority === CI_REPAIR_PRIORITY && current.themeId != null
          ? (await pendingRepairs(tx, current.themeId)).find((item) => item.id === candidate.id)
          : undefined;
      if (!recovered) {
        noteDequeueSkipIfOverlapHeld(candidate.taskId, 'theme_not_running');
        return null;
      }
      current = recovered;
    }

    if (
      deps.length > 0 &&
      (await hasUnfinishedCiDependency(tx, deps, candidate.orchestraSessionId))
    )
      return null;
    // Re-check concurrency limit
    const currentRunning = await tx.workflowQueueItem.count({
      where: { status: 'running' },
    });
    if (currentRunning >= maxConcurrency) {
      return null; // Concurrency limit reached
    }
    const gate = await prepareRepairAcquisition(tx, current, maxConcurrency);
    if (!gate.allowed) return { updated: null, changes: gate.changes };

    const prepared = hasPreparedCiRepairReservation({ ...current, result: gate.changes.result });
    if (prepared) {
      const slot = await resolveThemeSlot(tx, current.taskId);
      if (slot.kind !== 'enrolled' || slot.themeId !== current.themeId) {
        // 在籍を証明できなければ、途中で行った予約と保留も取り消す。
        throw new ThemeSlotUnconfirmed();
      }
    } else if (awaitingThemeSlot) {
      // 同順位の通常候補や、事前確認の後で受付が失効した候補は枠を取得できない。
      throw new ThemeSlotUnconfirmed();
    }

    const updated = await tx.workflowQueueItem.update({
      where: { id: candidate.id },
      data: {
        status: 'running',
        startedAt: new Date(),
        ...(gate.changes.result !== current.result || validatedRepair
          ? { result: clearAcquiredRepairReceipt(gate.changes.result) }
          : {}),
      },
    });
    return { updated, changes: gate.changes };
  }).catch((err: unknown) => {
    if (err instanceof ThemeSlotUnconfirmed) return null;
    throw err;
  });

  if (acquired) logRepairAcquisition(acquired.changes);
  return acquired?.updated ?? null;
}
