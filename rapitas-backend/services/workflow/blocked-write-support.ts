/**
 * blocked-write-support
 *
 * Helpers around the aggregate blocked write: telling a lost write condition from a failure,
 * finding the repair-cutoff row already on record, and keeping the reason on record when a hold
 * cannot be written. Not responsible for the hold itself (blocked-task-write).
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { prisma } from '../../config/database';
import { writeBlockedTaskWithReason, type BlockedTaskWriteInput } from './blocked-task-write';
import { recordTransition } from './transition-recorder';
import { NOT_RECORD_ONLY } from './record-only-causes';

/**
 * Causes attemptVerifyRepair records itself when it cuts a repair loop off.
 * NOTE: strings, not imports — the owning modules pull in heavy graphs and one is a protected
 * path; blocked-write-support.test pins them to the exported constants.
 */
export const CUTOFF_CAUSES: readonly string[] = [
  'verify_repair_non_repairable',
  'verify_repair_non_convergence',
  'verify_repair_lifetime_exceeded',
  'verify_invariant_no_convergence',
];

/** The invariant cutoff's cause, for the caller that records it just before holding. */
export const INVARIANT_CUTOFF_CAUSE = 'verify_invariant_no_convergence';

/** Minimal logger the helpers need. */
type ErrorLogger = { error: (obj: unknown, msg: string) => void };

/**
 * Whether a blocked write lost its condition (the task changed) rather than failing.
 *
 * @param err - Error thrown by the aggregate writer / 集約関数が投げたエラー
 * @returns True for a lost condition / 前提不一致なら true
 */
export function isBlockedTaskConflict(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'BLOCKED_TASK_CONFLICT';
}

/**
 * The cutoff cause on the task's latest row, so the hold can complete that row instead of
 * adding one. Returns null when the latest row is something else or cannot be read.
 *
 * @param taskId - Task id / タスクID
 * @returns The cutoff cause, or null / 打ち切りの cause か null
 */
export async function readRecordedCutoffCause(taskId: number): Promise<string | null> {
  try {
    const latest = await prisma.workflowTransition.findFirst({
      where: { taskId, ...NOT_RECORD_ONLY },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { cause: true },
    });
    return latest && CUTOFF_CAUSES.includes(latest.cause) ? latest.cause : null;
  } catch {
    // An unreadable log only costs the row merge: the hold then writes its own reason row.
    return null;
  }
}

/**
 * The cause for a hold that follows a repair attempt: after a cutoff the row already on record
 * is completed, otherwise the path's own cause gets a new row.
 *
 * @param taskId - Task id / タスクID
 * @param cutoff - Whether the repair attempt recorded a cutoff / 打ち切りを記録済みか
 * @param cause - The path's own cause / 経路自身の cause
 * @returns Fields to spread into the hold input / ブロック入力に展開する項目
 */
export async function resolveHoldCause(
  taskId: number,
  cutoff: boolean | undefined,
  cause: string,
): Promise<{ cause: string; alreadyRecordedCause?: string }> {
  const recorded = cutoff ? await readRecordedCutoffCause(taskId) : null;
  return recorded ? { cause: recorded, alreadyRecordedCause: recorded } : { cause };
}

/**
 * Keep the decision on record when the hold could not be written. The row carries no
 * `taskStatusTo`, so it never reads as a hold. Never throws.
 *
 * @param input - The hold that failed / 失敗したブロックの入力
 * @param err - Why it failed / 失敗の原因
 */
export async function recordUnheldBlockReason(
  input: BlockedTaskWriteInput,
  err: unknown,
): Promise<void> {
  const stage = input.rowStatus ?? (await readStage(input.taskId));
  await recordTransition({
    taskId: input.taskId,
    fromStatus: stage.fromStatus,
    toStatus: stage.toStatus,
    actor: input.actor,
    cause: input.cause,
    phase: input.phase,
    executionId: input.executionId,
    sessionId: input.sessionId,
    metadata: {
      ...input.metadata,
      reason: input.reason,
      source: input.source,
      blockWriteFailed: true,
      blockWriteError: err instanceof Error ? err.message : String(err),
    },
    invariantViolation: input.invariantViolation,
    invariantMessage: input.invariantMessage,
  }).catch(() => {});
}

/**
 * Block with a reason; on failure log it and keep the reason on record. Never throws.
 *
 * @param db - Client that can open a transaction / トランザクションを開けるクライアント
 * @param input - Task, hold fields and reason / 対象タスク・項目・理由
 * @param log - Caller's logger / 呼び出し元のロガー
 * @returns True when the hold landed / ブロックできたら true
 */
export async function blockTaskOrRecordReason(
  db: Pick<PrismaClient, '$transaction'>,
  input: BlockedTaskWriteInput,
  log: ErrorLogger,
): Promise<boolean> {
  try {
    await writeBlockedTaskWithReason(db, input);
    return true;
  } catch (err) {
    log.error(
      { err, taskId: input.taskId, cause: input.cause },
      '[blocked-write] Failed to block the task with its reason — task left unblocked',
    );
    if (!input.alreadyRecordedCause) await recordUnheldBlockReason(input, err);
    return false;
  }
}

async function readStage(taskId: number) {
  const task = await Promise.resolve()
    .then(() =>
      prisma.task.findUnique({
        where: { id: taskId },
        select: { status: true, workflowStatus: true },
      }),
    )
    .catch(() => null);
  const stage = task?.workflowStatus ?? task?.status ?? 'in_progress';
  return { fromStatus: stage, toStatus: stage };
}
