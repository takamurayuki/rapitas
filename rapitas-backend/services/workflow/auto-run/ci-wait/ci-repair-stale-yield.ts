/**
 * ci-repair-stale-yield
 *
 * Decides what an acquisition does with a `ciRepairYield` mark on the queue item, and drops a
 * `resuming` mark whose phase the task has already moved past (task 1711).
 * Not responsible for parking at a boundary or for consuming a matching mark (ci-repair-handoff).
 */
import type { Prisma } from '../../../../generated/prisma-postgres';
import { logCycleEvent } from '../../../observability';
import type { ItemClaim } from '../../workflow-runner.types';
import { canResumeYield, readQueueResult, type RepairYield } from './ci-repair-handoff';

type QueueItem = Prisma.WorkflowQueueItemGetPayload<object>;

/** The resume context handed to the orchestrator when a mark matches the current phase. */
export type YieldResume = {
  claim: ItemClaim;
  taskId: number;
  themeId: number;
  entry: RepairYield;
};

/**
 * Drop a `resuming` mark whose phase differs from the task's current phase, once the repair it
 * yielded to is finished, and record the current phase as the boundary.
 *
 * @param tx - Claim transaction / 取得のトランザクション
 * @param claim - The runner's claim / 実行役の取得
 * @param item - The queue item as read in this transaction / 読み取った項目
 * @param entry - The item's yield mark / 譲りの印
 * @param currentStatus - The task's current phase / 現在の段階
 * @returns True when the mark was removed by this call / 印を外したら true
 */
export async function discardStaleYield(
  tx: Prisma.TransactionClient,
  claim: ItemClaim,
  item: QueueItem,
  entry: RepairYield,
  currentStatus: string,
): Promise<boolean> {
  if (entry.state !== 'resuming' || entry.phase === currentStatus) return false;
  if (!(await canResumeYield(tx, entry))) return false;
  const next = readQueueResult(item.result);
  delete next.ciRepairYield;
  next.ciRepairBoundaryPhase = currentStatus;
  // NOTE: The previous `result` is part of the condition, so a concurrent writer wins and we skip.
  const written = await tx.workflowQueueItem.updateMany({
    where: {
      id: claim.itemId,
      status: 'running',
      startedAt: claim.claimedAt,
      result: item.result,
    },
    data: { result: JSON.stringify(next) },
  });
  if (written.count !== 1) return false;
  logCycleEvent('ci_repair.stale_yield_discarded', {
    task: item.taskId,
    victimItemId: item.id,
    repairItemId: entry.repairItemId,
    transitionId: entry.transitionId,
    yieldPhase: entry.phase,
    currentPhase: currentStatus,
  });
  return true;
}

/**
 * Decide whether an acquisition may proceed given the item's yield mark.
 *
 * @param tx - Claim transaction / 取得のトランザクション
 * @param claim - The runner's claim / 実行役の取得
 * @param taskId - The item's task / タスクID
 * @param item - The queue item (with a theme) / 項目
 * @param entry - The item's yield mark / 譲りの印
 * @param currentStatus - The task's current phase / 現在の段階
 * @returns `allowed`, plus `resume` only when the mark matches the phase and is consumed / 判定
 */
export async function decideYield(
  tx: Prisma.TransactionClient,
  claim: ItemClaim,
  taskId: number,
  item: QueueItem,
  entry: RepairYield,
  currentStatus: string,
): Promise<{ allowed: boolean; resume?: YieldResume }> {
  // A discarded mark proceeds as a plain acquisition: no `resume`, so the saved worktree is unused.
  if (await discardStaleYield(tx, claim, item, entry, currentStatus)) return { allowed: true };
  const allowed =
    entry.state === 'resuming' &&
    entry.phase === currentStatus &&
    (await canResumeYield(tx, entry));
  if (!allowed) return { allowed };
  return { allowed, resume: { claim, taskId, themeId: item.themeId as number, entry } };
}
