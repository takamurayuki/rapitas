/**
 * required-merge-hold
 *
 * The single write that every completion path uses when `autoMergePR` was
 * requested and the PR exists but GitHub has not merged it yet: park the task at
 * `verify_done` / `in-progress` so the AutoMergeWatcher owns its completion.
 * Not responsible for DECIDING that a merge is required — that is
 * `isAwaitingRequiredMerge` (verify-settle-artifact-recovery.ts) — nor for
 * completing the task once the merge lands.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { ADVANCING_PHASE, CI_WAIT_PHASE } from './awaiting-ci';
import { recordTransition, type TransitionActor } from './transition-recorder';
import { TASK_DESCRIPTION_UPDATED_CAUSE } from './plan-decision/plan-decision-causes';

const log = createLogger('workflow:required-merge-hold');

/**
 * Transition cause recorded whenever a completion path defers to the merge
 * watcher. Distinct from `verify_passed` (completed) and
 * `verify_pr_not_created` (blocked, no PR): here the PR exists and verification
 * passed — only the REQUESTED merge is outstanding.
 */
export const AWAITING_REQUIRED_MERGE_CAUSE = 'verify_awaiting_required_merge';

/**
 * True when the task is already parked in the held shape AND its latest transition is this same
 * hold. Re-recording it would append another `verify_done -> verify_done` row per caller retry,
 * which detectRepeatLoop then reports as a loop (task 1001). A hold after any other transition
 * (e.g. ci_repair) is a NEW wait and is still recorded. Fails open on any read error so a
 * lookup problem can never swallow a legitimate hold.
 */
async function isAlreadyHeld(taskId: number): Promise<boolean> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { status: true, workflowStatus: true },
    });
    if (task?.status !== 'in-progress' || task.workflowStatus !== 'verify_done') return false;
    const last = await prisma.workflowTransition.findFirst({
      where: { taskId, NOT: { cause: TASK_DESCRIPTION_UPDATED_CAUSE } },
      orderBy: { createdAt: 'desc' },
      select: { cause: true, toStatus: true },
    });
    return last?.cause === AWAITING_REQUIRED_MERGE_CAUSE && last.toStatus === 'verify_done';
  } catch {
    return false;
  }
}

/**
 * Hold a verified task at `verify_done` until its required merge is confirmed.
 *
 * The written shape (`status: 'in-progress'`, `workflowStatus: 'verify_done'`)
 * is exactly what auto-merge-candidates.ts's `isAwaitingCi` predicate looks for,
 * so a held task is picked up by the watcher on its next tick. The update is
 * CONDITIONAL: a task another path already completed, or one that was
 * cancelled/archived meanwhile, is left alone rather than resurrected.
 *
 * @param p.taskId - Task to hold. / 保留するタスクID
 * @param p.fromStatus - Workflow status the caller observed. / 呼び出し元が見たワークフロー状態
 * @param p.actor - Transition actor (defaults to `system`). / 遷移の実行主体
 * @param p.sessionId - Session to attribute the transition to, if any. / 紐づけるセッションID
 * @param p.source - Caller name, for the log line. / 呼び出し元の名前（ログ用）
 * @param p.metadata - Extra transition metadata. / 追加メタデータ
 * @param p.fromStatusIn - Task.status values eligible for this CAS. Defaults to
 *   the set every ordinary caller uses (`todo`/`in-progress`/`in_progress`).
 *   Widening this (e.g. to include `blocked`) is the caller's decision AND the
 *   caller's responsibility: this function does not itself re-derive whether a
 *   `blocked` row is stop-derived — see blocked-pr-retry-recovery.ts's
 *   `canReviveBlockedPrRetry`, which must be checked before passing a widened
 *   set. Never pass a status here that this function has not been explicitly
 *   asked to trust. / このCASが許容する Task.status の集合（既定は変更しない）
 * @param p.requireNotExcluded - When true the CAS also requires `autoRunExcluded: false`, so an
 *   operator exclusion landing after the caller's own read is never overwritten (task 1563).
 *   Omitted → the where is unchanged. / trueなら対象外タスクを書き換えない（既定は従来どおり）
 * @returns True when the task is parked at the end of this call — including when it was already
 *   parked by an earlier identical hold (no new transition is written). False when the CAS lost.
 *   / 保留状態になった場合 true（保留済みの再呼び出しを含む）。CAS敗北は false
 */
export async function holdForRequiredMerge(p: {
  taskId: number;
  fromStatus: string | null;
  actor?: TransitionActor;
  sessionId?: number;
  source: string;
  metadata?: Record<string, unknown>;
  fromStatusIn?: string[];
  requireNotExcluded?: boolean;
}): Promise<boolean> {
  if (await isAlreadyHeld(p.taskId)) {
    log.info(
      { taskId: p.taskId, source: p.source },
      '[required-merge-hold] Task already held for the required merge — duplicate hold skipped',
    );
    return true;
  }

  // Task 1568: one transaction — the hold and the queue item's CI-wait phase become visible
  // together, so the scheduler can only ever see "held and releasable" or "not held".
  const held = await prisma
    .$transaction(async (tx) => {
      const res = await tx.task.updateMany({
        where: {
          id: p.taskId,
          workflowStatus: p.fromStatus,
          status: { in: p.fromStatusIn ?? ['todo', 'in-progress', 'in_progress'] },
          ...(p.requireNotExcluded ? { autoRunExcluded: false } : {}),
        },
        data: { status: 'in-progress', workflowStatus: 'verify_done', updatedAt: new Date() },
      });
      if (res.count > 0) {
        await tx.workflowQueueItem.updateMany({
          // A runner that is advancing the item keeps it: the runner moves it to the CI-wait phase
          // itself when its advance ends (workflow-runner-item-claim.ts).
          where: { taskId: p.taskId, status: 'running', currentPhase: { not: ADVANCING_PHASE } },
          data: { currentPhase: CI_WAIT_PHASE },
        });
      }
      return res;
    })
    .catch((err) => {
      log.warn({ err, taskId: p.taskId }, '[required-merge-hold] Hold write failed');
      return { count: 0 };
    });

  if (held.count === 0) {
    log.info(
      { taskId: p.taskId, source: p.source },
      '[required-merge-hold] Task already left the holdable state — no hold recorded',
    );
    return false;
  }

  await recordTransition({
    taskId: p.taskId,
    fromStatus: p.fromStatus,
    toStatus: 'verify_done',
    actor: p.actor ?? 'system',
    cause: AWAITING_REQUIRED_MERGE_CAUSE,
    phase: 'verify',
    sessionId: p.sessionId,
    metadata: { source: p.source, ...(p.metadata ?? {}) },
  }).catch(() => {});

  log.info(
    { taskId: p.taskId, source: p.source },
    '[required-merge-hold] autoMergePR requested and PR on record — holding at verify_done until the merge is confirmed',
  );
  return true;
}
