/**
 * workflow-runner-item-claim
 *
 * Makes every write a WorkflowRunner does on its queue item, and every phase it advances, conditional
 * on a database claim (task 1568). The claim is ONE transaction: write the task row (`updatedAt`
 * only — the row lock that serialises it against the scheduler's hand-back and ci-self-repair),
 * then move the runner's `running` item out of the CI-wait phase. The hand-back only completes a
 * `running` item that is still in that phase, so exactly one of the two wins; a lost claim means
 * the item is no longer ours and the runner withdraws without touching task or item.
 * "Ours" means the same acquisition: `running` AND the `startedAt` taken at claim time (task 1618).
 * Not responsible for deciding what the loop does next.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { WorkflowAdvanceResult } from './workflow-types';
import type { WorkflowOrchestrator } from './workflow-orchestrator';
import { ADVANCING_PHASE, CI_WAIT_PHASE, isCiWaitTask } from './awaiting-ci';
import { AWAITING_REQUIRED_MERGE_CAUSE } from './required-merge-hold';
import { isItemStillOwned } from './awaiting-ci-lookup';
import type { ItemClaim } from './workflow-runner.types';
import { TASK_DESCRIPTION_UPDATED_CAUSE } from './plan-decision/plan-decision-causes';
import {
  canResumeYield,
  ownedPhase,
  resumedPhase,
  withQueueResult,
  yieldOf,
} from './auto-run/ci-wait/ci-repair-handoff';
import {
  parkAtPhaseBoundary,
  reportPhaseBoundary,
} from './auto-run/ci-wait/ci-repair-preempt-park';

const log = createLogger('workflow-runner');

/** Whether the configured client can run transactions (always true for a real Prisma client). */
export function hasTransactions(): boolean {
  return typeof (prisma as { $transaction?: unknown }).$transaction === 'function';
}

/**
 * The claim a dequeued item was taken with.
 *
 * @param item - The item as returned by the dequeue / dequeue が返した項目
 * @returns Item id and its acquisition mark / 項目IDと取得のしるし
 */
export function claimOf(item: { id: number; startedAt?: Date | null }): ItemClaim {
  return { itemId: item.id, claimedAt: item.startedAt ?? null };
}

// NOTE: `startedAt` must be null, never undefined, when absent: Prisma drops an undefined condition.
function ownedWhere(claim: ItemClaim) {
  return { id: claim.itemId, status: 'running', startedAt: claim.claimedAt };
}

const sameInstant = (a: Date | null | undefined, b: Date | null): boolean =>
  (a?.getTime() ?? null) === (b?.getTime() ?? null);

/**
 * Whether the item is still `running` under this very claim. Fail-closed on a read error.
 *
 * @param claim - The runner's claim / 実行役の取得
 * @returns True only while no one else has taken the item / 取り直されていなければ true
 */
export async function isClaimStillOwned(claim: ItemClaim): Promise<boolean> {
  if (!(await isItemStillOwned(claim.itemId))) return false;
  // NOTE: Same reason as runIfOwned — only a test double lacks transactions.
  if (!hasTransactions()) return true;
  try {
    const row = await prisma.workflowQueueItem.findUnique({
      where: { id: claim.itemId },
      select: { startedAt: true },
    });
    return !!row && sameInstant(row.startedAt, claim.claimedAt);
  } catch {
    return false;
  }
}

/** Whether the task is parked for its required merge: held shape and the hold as latest cause. */
export async function taskParkedForCi(tx: ClaimTx, taskId: number): Promise<boolean> {
  const task = await tx.task.findUnique({
    where: { id: taskId },
    select: { status: true, workflowStatus: true, haltReason: true },
  });
  if (!isCiWaitTask(task) || task?.haltReason) return false;
  const last = await tx.workflowTransition.findFirst({
    where: { taskId, NOT: { cause: TASK_DESCRIPTION_UPDATED_CAUSE } },
    orderBy: { createdAt: 'desc' },
    select: { cause: true },
  });
  return last?.cause === AWAITING_REQUIRED_MERGE_CAUSE;
}

/** Outcome of {@link claimQueueItem}. */
export type ClaimResult = 'claimed' | 'lost' | 'keep';

/** advanceの成功・失敗にかかわらず、CI待ちなら所有中の項目を引き渡して撤退する。 */
export async function handOffAfterAdvance(claim: ItemClaim, taskId: number): Promise<boolean> {
  const { itemId } = claim;
  if (!hasTransactions()) return false;
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.task.updateMany({ where: { id: taskId }, data: { updatedAt: new Date() } });
      const claimed = await tx.workflowQueueItem.updateMany({
        where: ownedWhere(claim),
        data: { updatedAt: new Date() },
      });
      if (claimed.count !== 1) {
        logNotOurs(claim, taskId);
        return true;
      }
      if (!(await taskParkedForCi(tx, taskId))) return false;
      await tx.workflowQueueItem.updateMany({
        where: ownedWhere(claim),
        data: { currentPhase: CI_WAIT_PHASE },
      });
      return true;
    });
  } catch (err) {
    log.warn({ err, itemId, taskId }, 'CI待ち引渡しの照会に失敗したためrunnerは撤退します');
    return true;
  }
}

// NOTE: info, not warn — a re-claim or hand-back is expected, and a warn would file a concern.
function logNotOurs(claim: ItemClaim, taskId: number): void {
  log.info(
    { itemId: claim.itemId, taskId, claimedAt: claim.claimedAt },
    '[WorkflowRunner] Queue item is not under this claim — leaving it untouched',
  );
}

/** Transaction client handed to the write that runs inside the claim. */
export type ClaimTx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Claim the runner's item before acting on it, optionally performing a short write in the SAME
 * transaction so nothing (a re-hold, a hand-back) can slip in between the claim and the write.
 *
 * @param claim - The runner's claim on its queue item / 実行役の取得
 * @param taskId - Its task (row-locked by the claim) / 項目のタスクID
 * @param phase - Phase to leave the item in, or null to leave the phase untouched / 残すフェーズ
 * @param keepCiWait - A progress write must not leave a CI wait: answer `keep` instead / 進捗書き込み用
 * @param write - Short write run inside the transaction after a successful claim / 同一トランザクションの書き込み
 * @returns `claimed`, `lost` (not running any more: handed back, completed, cancelled, requeued,
 *   re-claimed, or no such row) or `keep` (progress write while the item is in the CI-wait phase) / 結果
 * @throws When the transaction fails (database unreachable, write rejected): nothing was written / 失敗時
 */
export async function claimQueueItem(
  claim: ItemClaim,
  taskId: number,
  phase: string | null,
  keepCiWait = false,
  write?: (tx: ClaimTx) => Promise<unknown>,
): Promise<ClaimResult> {
  return prisma.$transaction(async (tx): Promise<ClaimResult> => {
    await tx.task.updateMany({ where: { id: taskId }, data: { updatedAt: new Date() } });
    if (keepCiWait) {
      const row = await tx.workflowQueueItem.findUnique({
        where: { id: claim.itemId },
        select: { status: true, currentPhase: true, startedAt: true },
      });
      if (!row || row.status !== 'running' || !sameInstant(row.startedAt, claim.claimedAt)) {
        return 'lost';
      }
      if (row.currentPhase === CI_WAIT_PHASE) return 'keep';
    }
    const moved = await tx.workflowQueueItem.updateMany({
      where: ownedWhere(claim),
      data:
        phase === null ? { updatedAt: new Date() } : { currentPhase: phase, updatedAt: new Date() },
    });
    if (moved.count !== 1) return 'lost';
    if (write) await write(tx);
    return 'claimed';
  });
}

/**
 * Run `op` only after a successful claim. Fail-closed: when the claim cannot be made (the
 * transaction threw) the item is treated as not ours and `op` never runs.
 *
 * @param claim - The runner's claim / 実行役の取得
 * @param taskId - Its task / タスクID
 * @param phase - Phase to leave the item in / 残すフェーズ
 * @param op - The operation (a long advance, or nothing when `write` did the job) / 実行する操作
 * @param keepCiWait - See {@link claimQueueItem} / 進捗書き込み用
 * @param write - See {@link claimQueueItem} / 同一トランザクションの書き込み
 * @returns `{ ran: true, value }`, or `{ ran: false }` when the item is no longer ours / 実行結果
 */
export async function runIfOwned<T>(
  claim: ItemClaim,
  taskId: number,
  phase: string | null,
  op: () => Promise<T>,
  keepCiWait = false,
  write?: (tx: ClaimTx) => Promise<unknown>,
): Promise<{ ran: true; value: T } | { ran: false }> {
  // NOTE: Unit tests of the runner stub `prisma` without transactions; a real Prisma client always
  // has them, so this only skips the claim for doubles. A database ERROR below still fails closed.
  if (!hasTransactions()) return { ran: true, value: await op() };
  let outcome: ClaimResult;
  try {
    outcome = await claimQueueItem(claim, taskId, phase, keepCiWait, write);
  } catch (err) {
    log.warn(
      { err, itemId: claim.itemId, taskId },
      '[WorkflowRunner] Claim failed — treating the item as not ours',
    );
    return { ran: false };
  }
  if (outcome === 'lost') logNotOurs(claim, taskId);
  if (outcome !== 'claimed') return { ran: false };
  return { ran: true, value: await op() };
}

/** The one orchestrator method the loop calls. */
type Advancer = Pick<WorkflowOrchestrator, 'advanceWorkflow'>;

/**
 * Claim the item for an advance, then hand back the orchestrator to call.
 *
 * The claim is awaited HERE, before the caller starts the phase: `advanceWorkflow` must be called
 * synchronously afterwards, or the restart-gate admission handed over by startPhaseUnlessHalted
 * (guarded-start.ts) is already closed when the orchestrator asks for it.
 *
 * @param orchestrator - Real orchestrator / オーケストレーター
 * @param claim - The runner's claim / 実行役の取得
 * @param taskId - Its task / タスクID
 * @param currentStatus - Phase the loop is on, reported when skipped / 現在のフェーズ
 * @returns The real orchestrator, or one that only reports a skip when the item is not ours
 */
export async function claimAdvance(
  orchestrator: Advancer,
  claim: ItemClaim,
  taskId: number,
  currentStatus: string,
): Promise<Advancer> {
  let boundary: Awaited<ReturnType<typeof parkAtPhaseBoundary>> = null;
  let resume: Parameters<typeof resumedPhase.run>[0] | undefined;
  let allowed = true;
  const owned = await runIfOwned(
    claim,
    taskId,
    ADVANCING_PHASE,
    async () => null,
    false,
    async (tx) => {
      const item = await tx.workflowQueueItem.findUnique({ where: { id: claim.itemId } });
      if (item?.themeId == null) return;
      const entry = yieldOf(item);
      if (entry) {
        allowed =
          entry.state === 'resuming' &&
          entry.phase === currentStatus &&
          (await canResumeYield(tx, entry));
        if (allowed) resume = { claim, taskId, themeId: item.themeId, entry };
        return;
      }
      boundary = await parkAtPhaseBoundary(tx, claim, taskId, currentStatus);
      if (boundary?.parked) {
        allowed = false;
        return;
      }
      await tx.workflowQueueItem.updateMany({
        where: ownedWhere(claim),
        data: { result: withQueueResult(item, { ciRepairBoundaryPhase: currentStatus }) },
      });
    },
  );
  if (owned.ran) reportPhaseBoundary(boundary, currentStatus);
  if (owned.ran && allowed)
    return {
      advanceWorkflow: (...args) =>
        ownedPhase.run({ claim, taskId }, () => {
          const advance = () => orchestrator.advanceWorkflow(...args);
          const phase = resume;
          if (!phase) return advance();
          return resumedPhase.run(phase, async () => {
            try {
              return await advance();
            } finally {
              phase.removeListener?.();
              await phase.recorded;
            }
          });
        }),
    };
  // Handed back: report "someone else owns it" — the loop's skip branch then only re-queues
  // through the guarded writer, which is a no-op for a handed-back item.
  return {
    advanceWorkflow: async () => ({
      success: true,
      skipped: true,
      role: 'implementer',
      status: currentStatus as WorkflowAdvanceResult['status'],
    }),
  };
}
