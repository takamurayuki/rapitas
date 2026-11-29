/** Validate repair receipts and preserve repair queue metadata across acquisitions. */
import type { WorkflowQueueService } from './workflow-queue';
import { createLogger } from '../../config/logger';
import { recordTransition } from './transition-recorder';
import { readQueueResult, withQueueResult } from './auto-run/ci-wait/ci-repair-handoff';
import type { Prisma, PrismaClient, WorkflowQueueItem } from '../../generated/prisma-postgres';
import * as ciWait from './awaiting-ci-lookup';
import { AWAITING_CI_PHASE } from './awaiting-ci';
import { readRepairQueueEligibility } from './verify-repair-queue';

export async function canAcquireRepairQueue(
  tx: Prisma.TransactionClient,
  item: { taskId: number; result?: string | null },
): Promise<boolean> {
  if (!item.result) return true;
  let stored: unknown;
  try {
    stored = JSON.parse(item.result);
  } catch {
    return false;
  }
  if (!stored || typeof stored !== 'object' || !('repairResume' in stored)) return true;
  const receipt = stored.repairResume;
  if (
    !receipt ||
    typeof receipt !== 'object' ||
    !('updatedAt' in receipt) ||
    !('workflowStatus' in receipt) ||
    !('executionId' in receipt) ||
    typeof receipt.updatedAt !== 'string' ||
    typeof receipt.workflowStatus !== 'string' ||
    !(
      receipt.executionId === null ||
      (typeof receipt.executionId === 'number' &&
        Number.isSafeInteger(receipt.executionId) &&
        receipt.executionId > 0)
    )
  )
    return false;
  const updatedAt = new Date(receipt.updatedAt);
  if (!Number.isFinite(updatedAt.getTime())) return false;
  return (
    (await readRepairQueueEligibility(tx, item.taskId, {
      updatedAt,
      workflowStatus: receipt.workflowStatus,
      executionId: receipt.executionId,
    })) !== 'held'
  );
}

/** Consume the admission-only metadata when first acquired; phase results use result later. */
export function clearAcquiredRepairReceipt(result: string | null): string | null {
  if (!result) return result;
  const stored = JSON.parse(result) as Record<string, unknown> | null;
  if (!stored || typeof stored !== 'object' || !('repairResume' in stored)) return result;
  delete stored.repairResume;
  return Object.keys(stored).length ? JSON.stringify(stored) : null;
}

/** 上限に達するまで、直列化競合や CAS の衝突を同じ入口からやり直す。 */
export class ReservationChanged extends Error {}

export async function withReservationTransaction<T>(
  db: PrismaClient,
  op: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(op, { isolationLevel: 'Serializable' });
    } catch (err) {
      const conflict =
        err instanceof ReservationChanged || (err as { code?: string })?.code === 'P2034';
      if (!conflict || attempt >= 3) throw err;
    }
  }
}

export async function recoverLegacyAdmission(
  tx: Prisma.TransactionClient,
  item: WorkflowQueueItem,
  transition: { id: number; toStatus: string; metadata: string; createdAt: Date },
  runningStatuses: string[],
) {
  const attempt = readQueueResult(transition.metadata).attempt;
  if (
    typeof attempt !== 'number' ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    item.queuedAt < transition.createdAt ||
    item.currentPhase !== transition.toStatus
  )
    return null;
  const open = await tx.workflowQueueItem.count({
    where: { taskId: item.taskId, status: { in: ['queued', ...runningStatuses] } },
  });
  if (open !== 1) return null;
  const result = withQueueResult(item, {
    ciRepairAdmission: { transitionId: transition.id, attempt, state: 'pending' },
  });
  const updated = await tx.workflowQueueItem.updateMany({
    where: { id: item.id, status: 'queued', result: item.result },
    data: { result },
  });
  if (updated.count !== 1) throw new ReservationChanged();
  return { ...item, result };
}

/** 従来の CI 修正の再投入。テーマ管理外で既存の復旧処理を維持する。 */
export const ENQUEUE_FAILED_CAUSE = 'workflow_queue_enqueue_failed';

export async function enqueueLegacyCiRepair(
  prisma: PrismaClient,
  queue: Pick<WorkflowQueueService, 'enqueue'>,
  taskId: number,
  themeId: number | null | undefined,
  newStatus: string,
): Promise<void> {
  const log = createLogger('workflow:ci-self-repair');
  // Re-enqueue so the status-driven WorkflowRunner re-runs implement → verify.
  // NOTE: carry the task's themeId — the theme scheduler only sees queue items
  // tagged with its themeId (getThemeActiveQueueItems), so an untagged repair
  // item left the theme reading the task's OLD terminal item as "completed"
  // and re-selecting the same task every 12s (tasks 909/907/881, 2026-09-20).
  try {
    await queue.enqueue({
      taskId,
      ...(themeId != null ? { themeId } : {}),
      priority: 60,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('already in the queue')) {
      // A tick raced us — fine, the existing queue item covers this run.
    } else {
      // enqueue() failed before a WorkflowQueueItem was created, so nobody will
      // ever dispatch this task — revert to 'todo' (keeping workflowStatus) so
      // the next reconcile pass (60s) re-queues it instead of the 45-minute
      // orphan sweep having to catch it.
      log.warn(
        { err, taskId },
        '[ci-repair] Failed to re-enqueue task — reverting to todo for immediate reconciler pickup',
      );
      await prisma.task
        .update({ where: { id: taskId }, data: { status: 'todo', updatedAt: new Date() } })
        .catch((updateErr) =>
          log.warn(
            { err: updateErr, taskId },
            '[ci-repair] Failed to revert status to todo after enqueue failure',
          ),
        );
      // fromStatus/toStatus record WORKFLOW status (schema.prisma:134-137), which
      // is unchanged here — only task.status flips ('in-progress' -> 'todo'), the
      // same convention as the sibling revert causes (see lifecycle-manager.ts's
      // agent_lifecycle_shutdown_revert). isWithinRecoveryGrace only keys off
      // `cause` + timestamp (incident-signature-detectors.ts:219-229), so this
      // does not affect Pattern-B exclusion. The actual task.status change is
      // recorded explicitly in metadata for audit-trail completeness.
      await recordTransition({
        taskId,
        fromStatus: newStatus,
        toStatus: newStatus,
        actor: 'system',
        cause: ENQUEUE_FAILED_CAUSE,
        phase: 'verify',
        metadata: {
          reason: 'enqueue_failed',
          error: msg,
          taskStatusFrom: 'in-progress',
          taskStatusTo: 'todo',
        },
      });
    }
  }
}

export async function hasUnfinishedCiDependency(
  tx: Prisma.TransactionClient,
  ids: number[],
  orchestraSessionId: number | null,
) {
  const history = await tx.workflowQueueItem.findMany({
    where: {
      taskId: { in: ids },
      orchestraSessionId,
      status: 'completed',
      currentPhase: AWAITING_CI_PHASE,
    },
    select: { taskId: true },
  });
  if (
    history.length &&
    (await tx.task.count({
      where: { id: { in: history.map((row) => row.taskId) }, status: { not: 'done' } },
    }))
  )
    return true;
  for (const id of ids) if (await ciWait.readTaskAwaitingCi(id, tx)) return true;
  return false;
}
