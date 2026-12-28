/**
 * TaskRetryHandler
 *
 * Returns a blocked/failed task to the queue in a state that can actually
 * RECORD the work its re-run produces.
 * Not responsible for dispatching the re-run itself.
 */
import { prisma } from '../../config/database';
import { invalidateContextSnapshots } from '../../services/workflow/workflow-context-snapshot';
import { ConflictError, ValidationError } from '../../middleware/error-handler';
import { resolveImplementEntryStatus } from '../../services/workflow/verify-self-repair';
import { recordTransition } from '../../services/workflow/transition-recorder';
import { recordRequirementReviewRetryRequest } from '../../services/workflow/requirement-review-claim';
import { detectConflictReentry } from '../../services/workflow/conflict-resolution/conflict-reentry';
import { resumeFromNonConvergence } from './task-retry-nonconvergence';

/** Statuses a retry is allowed to act on. */
const RETRYABLE_STATUSES = new Set(['blocked', 'failed']);

/**
 * Roll the workflow back when it is parked somewhere nothing can be saved.
 *
 * Resetting `status` alone is not enough: ALLOWED_FILE_TYPES_BY_STATUS
 * .verify_done is an EMPTY set, so a task left there re-runs, works through a
 * full implementer phase, and is then refused when it PUTs verify.md ("file
 * type not allowed in current workflow status") — the run is discarded and the
 * task drifts straight back to where it started. Measured on task 632: a
 * 15.1 min / $4.15 implementer run whose result could never be recorded.
 *
 * @param taskId - Task being retried. / 再実行するタスク
 * @param workflowStatus - Its current workflowStatus. / 現在のworkflowStatus
 * @returns The status to roll back to, or null to leave it alone. / 巻き戻し先、無ければnull
 */
async function resolveRollbackTarget(
  taskId: number,
  workflowStatus: string | null,
): Promise<string | null> {
  if (workflowStatus !== 'verify_done') return null;
  // Same target the self-repair bounce uses — plan_approved when a plan exists,
  // else research_done. Both permit saving verify.
  return resolveImplementEntryStatus(taskId);
}

/** Stages a conflict re-entry may act on; anything earlier still needs research or approval. */
const REENTRY_STATUSES = new Set(['in_progress', 'verify_done', 'plan_approved', 'research_done']);

/**
 * Send a task whose branch still conflicts with its base to the implementer.
 * Resuming `in_progress` would run the verifier, which cannot resolve the merge
 * and stops on the same conflict again (task 1581).
 *
 * @param taskId - Task being retried. / 再実行するタスク
 * @param workflowStatus - Its current workflowStatus. / 現在のworkflowStatus
 * @returns The rollback (null = stay) and conflicts, or null to resume as before. / 競合の再開内容
 */
async function resolveConflictResume(taskId: number, workflowStatus: string | null) {
  if (!workflowStatus || !REENTRY_STATUSES.has(workflowStatus)) return null;
  const reentry = await detectConflictReentry(taskId);
  if (!reentry) return null;
  const entry = await resolveImplementEntryStatus(taskId).catch(() => null);
  if (!entry) return null;
  if (workflowStatus === entry) return { rollbackTo: null, reentry };
  // research_done with a plan (or plan_approved without one) is not ours to advance.
  if (workflowStatus !== 'in_progress' && workflowStatus !== 'verify_done') return null;
  return { rollbackTo: entry, reentry };
}

/** Same value as REVIEW_HOLD_HALT_REASON; `release-halt` refuses this one. */
const REVIEW_HOLD_REASON = 'awaiting_review_decision';

/**
 * Explain why a halted task is not retried and how to lift the halt.
 *
 * @param haltReason - The task's halt mark. / 止まりの印
 * @returns The message shown to the person retrying. / 利用者に出す文
 */
function haltedRetryMessage(haltReason: string): string {
  if (haltReason === REVIEW_HOLD_REASON) {
    return `やり直せません。レビュー保留（${haltReason}）で止まっています。release-halt では解けません。review-hold/resolve で解いてください。`;
  }
  return `やり直せません。このタスクは止まりの印（${haltReason}）が残っています。POST /workflow/tasks/:id/release-halt で、前と違う結果になる理由（hypothesis、10文字以上）を付けて解いてください。`;
}

/**
 * Handle `POST /tasks/:id/retry`.
 *
 * @param id - Task id. / タスクID
 * @param setStatus - Setter for the HTTP status code. / HTTPステータス設定関数
 * @returns The updated task, or an error body when absent. / 更新後タスク、無ければエラー
 * @throws {ValidationError} When the task is not blocked/failed. / blocked/failed以外の場合
 * @throws {ConflictError} When a halt mark is still set. / 止まりの印が残っている場合
 */
export async function retryTask(
  id: number,
  setStatus: (code: number) => void,
  retryRequestId?: string,
): Promise<unknown> {
  // haltReason is newer than the generated client may know (same cast as halt-release.ts).
  const task = (await prisma.task.findUnique({
    where: { id },
    select: { status: true, workflowStatus: true, haltReason: true },
  })) as { status: string; workflowStatus: string | null; haltReason?: string | null } | null;
  if (!task) {
    setStatus(404);
    return null;
  }
  if (!RETRYABLE_STATUSES.has(task.status)) {
    throw new ValidationError('blocked / failed のタスクのみ再実行できます');
  }
  // Auto-run never picks a halted task, so a "successful" retry would do nothing.
  // Must stay before the idempotency record, or a repeated key would answer 200.
  if (task.haltReason) {
    throw new ConflictError(haltedRetryMessage(task.haltReason));
  }

  if (retryRequestId) {
    const recorded = await recordRequirementReviewRetryRequest(prisma, id, retryRequestId);
    if (recorded === 'duplicate') {
      // The original request already owns any lifecycle mutation/evaluation.
      // Return current state without recording another transition.
      return prisma.task.findUnique({ where: { id } });
    }
  }

  const conflict = await resolveConflictResume(id, task.workflowStatus);
  // A conflict resume wins: the verifier's finding cannot be worked on before the merge.
  const resume = conflict ?? (await resumeFromNonConvergence(id, task.workflowStatus));
  const rolledBackTo = resume
    ? resume.rollbackTo
    : await resolveRollbackTarget(id, task.workflowStatus);
  const updated = await prisma.task.update({
    where: { id },
    data: {
      status: 'todo',
      completedAt: null,
      ...(rolledBackTo ? { workflowStatus: rolledBackTo } : {}),
    },
  });

  // Always record the transition, even when workflowStatus is left unchanged
  // (rolledBackTo === null) — isWithinRecoveryGrace (incident-signature-detectors.ts)
  // needs this row to grant the recovery grace period. Before task 709 this
  // call only fired for the verify_done rollback case, so every other
  // workflowStatus (research_done/plan_created/plan_approved/in_progress/
  // draft/null) left `status='todo'` reset with no transition recorded, and
  // the self-incident watcher's Pattern B fired on the shape immediately
  // (task #602).
  await recordTransition({
    taskId: id,
    fromStatus: task.workflowStatus,
    toStatus: rolledBackTo ?? task.workflowStatus ?? 'draft',
    actor: 'user',
    cause: 'task_retried',
    // The implementer prompt reads the conflicted files from here.
    metadata: { from: task.status, ...(conflict ? { conflictReentry: conflict.reentry } : {}) },
  }).catch(() => {});

  // A retry is a decision that the previous attempt's view of the world was
  // not good enough, and that includes what it was told: drop the frozen
  // retrieved context so the next phase recalls against the knowledge base
  // as it stands now. Best-effort — a stale snapshot is worse than a fresh
  // one, but neither is worth failing the retry over.
  await invalidateContextSnapshots(id).catch(() => 0);

  // countPriorRepairs resets the self-repair budget at the most recent
  // `task_retried` entry, so this row is what grants the retry a fresh slate.
  await prisma.activityLog
    .create({
      data: {
        taskId: id,
        action: 'task_retried',
        metadata: JSON.stringify({ from: task.status }),
        createdAt: new Date(),
      },
    })
    .catch(() => {});

  // Mark the skip notification read — notifyOnce dedups on an UNREAD
  // notification of the same task, so leaving it unread would suppress the
  // alert if this retry fails and the task is skipped again.
  await prisma.notification
    .updateMany({
      where: {
        type: 'auto_run_task_skipped',
        isRead: false,
        metadata: { contains: `"dedupKey":"auto_run_task_skipped:${id}"` },
      },
      data: { isRead: true, readAt: new Date() },
    })
    .catch(() => {});

  return updated;
}
