/**
 * TaskRetryNonConvergence
 *
 * Resumes a task stopped by a repair-loop cutoff at the implementer, with the cutoff's finding
 * written to verify.md. Not responsible for deciding when a loop is cut off, nor for updating
 * the task itself (task-retry-handler).
 */
import { prisma } from '../../config/database';
import { CUTOFF_CAUSES } from '../../services/workflow/blocked-write-support';
import { resolveImplementEntryStatus } from '../../services/workflow/verify-self-repair';
import { saveCommittedRepairFeedback } from '../../services/workflow/verify-repair-feedback-save';
import { repairFeedbackSources } from '../../services/workflow/verify-repair-pollution';

/** Stages this resume may act on; anything earlier still needs research or approval. */
const RESUMABLE_STATUSES = new Set([
  'in_progress',
  'verify_done',
  'plan_approved',
  'research_done',
]);

/** A stop recorded before one of these belongs to a run that was already resumed. */
const RESUME_CAUSES = new Set(['task_retried', 'blocked_auto_retry']);

const HISTORY_LIMIT = 100;

const UNREADABLE_REASON =
  '打ち切りの理由の記録が読めません。直前の verify.md の指摘を確認して直すこと。';

function parseMetadata(raw: string | null): { reason?: unknown; taskStatusTo?: unknown } {
  try {
    return JSON.parse(raw ?? '{}') ?? {};
  } catch {
    return {};
  }
}

/**
 * The finding of the task's current stop, when that stop is a repair-loop cutoff.
 * The `blocked_escalated` notice is not used: it is written once per task, so a
 * second stop has none.
 *
 * @param taskId - Task id. / タスクID
 * @returns The cutoff's reason, or null when the current stop is something else. / 指摘か null
 */
async function readCutoffReason(taskId: number): Promise<string | null> {
  const rows = await prisma.workflowTransition.findMany({
    where: { taskId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: HISTORY_LIMIT,
    select: { cause: true, metadata: true },
  });
  for (const { cause, metadata } of rows) {
    if (RESUME_CAUSES.has(cause)) return null;
    const meta = parseMetadata(metadata);
    if (CUTOFF_CAUSES.includes(cause)) {
      const reason = typeof meta.reason === 'string' ? meta.reason.trim() : '';
      return reason || UNREADABLE_REASON;
    }
    // A newer hold for another cause wins; rows without this mark are notices.
    if (meta.taskStatusTo === 'blocked') return null;
  }
  return null;
}

/**
 * Resume a cutoff-stopped task at the implementer. Resuming `in_progress` would run the
 * verifier on unchanged code and draw the same rejection again (task 2282).
 *
 * NOTE: Failures propagate on purpose — resuming without the finding repeats the stop.
 *
 * @param taskId - Task being retried. / 再実行するタスク
 * @param workflowStatus - Its current workflowStatus. / 現在のworkflowStatus
 * @returns The rollback (null = stay), or null to resume as before. / 再開内容、対象外は null
 * @throws {Error} When the history cannot be read or the finding cannot be saved. / 読み取り・保存の失敗
 */
export async function resumeFromNonConvergence(
  taskId: number,
  workflowStatus: string | null,
): Promise<{ rollbackTo: string | null } | null> {
  if (!workflowStatus || !RESUMABLE_STATUSES.has(workflowStatus)) return null;
  const reason = await readCutoffReason(taskId);
  if (!reason) return null;

  const entry = await resolveImplementEntryStatus(taskId);
  // research_done with a plan (or plan_approved without one) is not ours to advance.
  const canRollBack = workflowStatus === 'in_progress' || workflowStatus === 'verify_done';
  if (workflowStatus !== entry && !canRollBack) return null;

  await prisma.$transaction(async (tx) => {
    const row = await tx.workflowFile.findUnique({
      where: { taskId_fileType: { taskId, fileType: 'verify' } },
      select: { content: true, sha256: true, sizeBytes: true },
    });
    const { base } = repairFeedbackSources(row?.content ?? '', undefined);
    // Attempt 1: the retry reopens the repair-count window.
    await saveCommittedRepairFeedback(tx, taskId, reason, base, 1, row);
  });

  return { rollbackTo: workflowStatus === entry ? null : entry };
}
