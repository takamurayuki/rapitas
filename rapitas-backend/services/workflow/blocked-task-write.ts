/**
 * blocked-task-write
 *
 * Conditional hold writes shared by failure paths. `writeBlockedTaskWithReason` writes the hold
 * and its WorkflowTransition reason row in one transaction, so a hold without a recorded reason
 * cannot land. This is the only module allowed to store `status: 'blocked'`
 * (`local/no-direct-blocked-write`).
 * NOTE: the reason-less `writeBlockedTask` was removed (task 1671) once every caller had moved;
 * keeping it would leave a way to block a task with no recorded reason.
 */
import type { PrismaClient, Prisma } from '../../generated/prisma-postgres';
import type { TransitionActor } from './transition-recorder';
import { NOT_RECORD_ONLY } from './record-only-causes';
import { readShortcutState } from './no-change-shortcut/state';

/** Why a task is being blocked; stored on the WorkflowTransition row written with the hold. */
export interface BlockedTaskReason {
  /** Machine-readable cause (the row's `cause`). / 停止の原因コード */
  cause: string;
  /** Human-readable reason: which check or decision stopped the task. / 停止理由の本文 */
  reason: string;
  /** Who blocked the task. / 停止させた主体 */
  actor: TransitionActor;
  /** Code path that wrote the hold (module name). / 書き込んだ経路 */
  source: string;
  /** Workflow phase the decision belongs to. / 判断の属する段階 */
  phase?: string;
  /** Extra context merged into the row's metadata. / 追加の文脈 */
  metadata?: Record<string, unknown>;
  /** Agent execution that led to the hold. / 関係する実行ID */
  executionId?: number | null;
  /** Session column of a new row. / 行に残すセッションID */
  sessionId?: number | null;
  /** Invariant columns of a new row (a completed row keeps its own). / 行の不変条件違反の列 */
  invariantViolation?: boolean;
  invariantMessage?: string;
  /**
   * Cause the caller already recorded in this flow. When the latest row has it and was written no
   * earlier than the task revision read in the transaction, that row is completed with the reason
   * and taskStatusTo instead of adding a second one (keeps latest-row readers such as
   * `hasFreshVerifyRejection` intact). Any other latest row gets a new reason row.
   * 呼び出し元が既に記録した cause
   */
  alreadyRecordedCause?: string;
  /** Stages stored on the row instead of the derived ones, for rows readers already search by. / 行に入れる段階の指定 */
  rowStatus?: { fromStatus: string | null; toStatus: string };
}

/** Input of `writeBlockedTaskWithReason`. */
export interface BlockedTaskWriteInput extends BlockedTaskReason {
  /** Task to block. / ブロックするタスク */
  taskId: number;
  /** Extra task fields written with the hold. / 同時に書くタスクの項目 */
  data?: Prisma.TaskUpdateInput | Prisma.TaskUncheckedUpdateInput;
  /** Values the task must still hold at write time, or nothing is written. / 書き込み時の前提値 */
  expected?: { status?: string; workflowStatus?: string | null; updatedAt?: Date };
}

/** Result of a reasoned hold write. */
export interface BlockedTaskWriteResult {
  task: { id: number; title: string; status: string };
  /** False only when the fresh `alreadyRecordedCause` row was completed instead. / 新しい行を書いたか */
  transitionWritten: boolean;
  /** True when nothing was blocked: the "no change" shortcut was withdrawn instead (task 2023). */
  shortcutWithdrawn?: boolean;
}

type BlockTx = Pick<Prisma.TransactionClient, 'task' | 'workflowTransition'>;

/**
 * Block a task and record why, inside the caller's transaction. Throws (so the transaction rolls
 * back) when the reason is empty, the task is missing, it changed since it was read, or the
 * reason row cannot be written.
 *
 * @param tx - Transaction client / トランザクションクライアント
 * @param input - Task, hold fields and reason / 対象タスク・項目・理由
 * @returns Updated task and whether a row was written / 更新後のタスクと行の有無
 * @throws {Error} On empty reason, missing task, or a failed write / 理由が空・タスク不在・書き込み失敗
 */
export async function writeBlockedTaskWithReasonInTx(
  tx: BlockTx,
  input: BlockedTaskWriteInput,
): Promise<BlockedTaskWriteResult> {
  assertReason(input);
  const withdrawn = await withdrawInsteadOfBlocking(tx, input);
  if (withdrawn) return withdrawn;
  const { taskId, data = {}, expected = {} } = input;
  const current = await tx.task.findUnique({
    where: { id: taskId },
    select: { updatedAt: true, status: true, workflowStatus: true },
  });
  if (!current) throw new Error(`Cannot block missing task ${taskId}`);
  // A caller that decided on an earlier read passes that revision, so a change since then wins.
  const where: Prisma.TaskWhereUniqueInput = {
    id: taskId,
    updatedAt: expected.updatedAt ?? current.updatedAt,
  };
  if (expected.status !== undefined) where.status = expected.status;
  // An explicit null must stay in the condition; omitting it would match any workflowStatus.
  if (expected.workflowStatus !== undefined) where.workflowStatus = expected.workflowStatus;
  const task = await tx.task
    .update({
      where,
      data: {
        ...data,
        status: 'blocked',
        updatedAt: new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1)),
      },
      // Only what callers read: returning every column would tie each hold to the full schema.
      select: { id: true, title: true, status: true },
    })
    .catch(rethrowConflict);

  let mismatchedCause: string | undefined;
  if (input.alreadyRecordedCause) {
    const latest = await tx.workflowTransition.findFirst({
      where: { taskId, ...NOT_RECORD_ONLY },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, cause: true, metadata: true, createdAt: true },
    });
    // NOTE: A matching cause alone is not proof the reason is on record (task 1667 review): the row
    // must belong to this stop — written no earlier than the task revision read above, so a row
    // left by a past block that was later resumed never stands in — and it is completed with the
    // reason and taskStatusTo here, so the hold is findable and never reason-less.
    if (
      latest?.cause === input.alreadyRecordedCause &&
      latest.createdAt.getTime() >= current.updatedAt.getTime()
    ) {
      const recorded = parseMetadata(latest.metadata);
      const recordedReason = typeof recorded.reason === 'string' ? recorded.reason.trim() : '';
      await tx.workflowTransition.update({
        where: { id: latest.id },
        data: {
          metadata: JSON.stringify({
            ...recorded,
            reason: recordedReason ? recorded.reason : input.reason,
            blockSource: input.source,
            taskStatusFrom: current.status,
            taskStatusTo: 'blocked',
          }),
        },
      });
      return { task, transitionWritten: false };
    }
    mismatchedCause = input.alreadyRecordedCause;
  }

  const stage = current.workflowStatus ?? current.status;
  // NOTE: toStatus keeps the workflow stage (never 'blocked'): blocked-retry-resume-stage reads it
  // as the resume stage. The hold itself is findable through metadata.taskStatusTo.
  // A hold that also rewrites the stage records the stage written with it (the post-write stage).
  const derivedTo = typeof data.workflowStatus === 'string' ? data.workflowStatus : stage;
  const question =
    !input.rowStatus && derivedTo === 'awaiting_question'
      ? await readPendingQuestion(tx, taskId)
      : null;
  const { fromStatus, toStatus } = input.rowStatus ?? {
    fromStatus: question ? question.fromStatus : stage,
    toStatus: derivedTo,
  };
  await tx.workflowTransition.create({
    data: {
      taskId,
      fromStatus,
      toStatus,
      actor: input.actor,
      cause: input.cause,
      phase: input.phase ?? null,
      executionId: input.executionId ?? null,
      sessionId: input.sessionId ?? null,
      invariantViolation: input.invariantViolation ?? false,
      invariantMessage: input.invariantMessage ?? null,
      metadata: JSON.stringify({
        ...question?.resume,
        ...input.metadata,
        reason: input.reason,
        source: input.source,
        taskStatusFrom: current.status,
        taskStatusTo: 'blocked',
        ...(mismatchedCause ? { expectedRecordedCause: mismatchedCause } : {}),
      }),
    },
  });
  return { task, transitionWritten: true };
}

/**
 * Block a task and record why in one transaction; nothing is written unless both land.
 *
 * @param db - Client that can open a transaction / トランザクションを開けるクライアント
 * @param input - Task, hold fields and reason / 対象タスク・項目・理由
 * @returns Updated task and whether a row was written / 更新後のタスクと行の有無
 * @throws {Error} Same conditions as `writeBlockedTaskWithReasonInTx` / InTx と同じ条件
 */
export async function writeBlockedTaskWithReason(
  db: Pick<PrismaClient, '$transaction'>,
  input: BlockedTaskWriteInput,
): Promise<BlockedTaskWriteResult> {
  assertReason(input);
  const result = await db.$transaction((tx) => writeBlockedTaskWithReasonInTx(tx, input));
  if (result.shortcutWithdrawn) {
    const { finishWithdraw } = await import('./no-change-shortcut/withdraw');
    await finishWithdraw(input.taskId);
  }
  return result;
}

/**
 * Task 2023: inside the "no change needed" shortcut a failed verification is not a stop — the
 * shortcut is withdrawn and the planner takes over. A person's own stop is kept.
 */
async function withdrawInsteadOfBlocking(
  tx: BlockTx,
  input: BlockedTaskWriteInput,
): Promise<BlockedTaskWriteResult | null> {
  if (input.actor === 'user') return null;
  if (!(await readShortcutState(tx, input.taskId))) return null;
  const task = await tx.task.findUnique({
    where: { id: input.taskId },
    select: { id: true, title: true, status: true, workflowStatus: true, updatedAt: true },
  });
  const running = ['in_progress', 'verify_done', 'plan_approved'];
  if (!task || !running.includes(task.workflowStatus ?? '')) return null;
  const { expected = {} } = input;
  const changed =
    (expected.status !== undefined && expected.status !== task.status) ||
    (expected.workflowStatus !== undefined && expected.workflowStatus !== task.workflowStatus) ||
    (expected.updatedAt !== undefined && expected.updatedAt.getTime() !== task.updatedAt.getTime());
  const { withdrawShortcutInTx } = await import('./no-change-shortcut/withdraw');
  const trigger = `block:${input.cause}`;
  if (changed || !(await withdrawShortcutInTx(tx, { taskId: input.taskId, trigger }))) {
    rethrowConflict(Object.assign(new Error('Task changed before the hold'), { code: 'P2025' }));
  }
  return {
    task: { id: task.id, title: task.title, status: 'in-progress' },
    transitionWritten: true,
    shortcutWithdrawn: true,
  };
}

/**
 * Marks a lost write condition so callers can tell it from a write failure (see
 * `isBlockedTaskConflict`). P2025 is Prisma's "record to update not found".
 */
function rethrowConflict(err: unknown): never {
  if ((err as { code?: unknown } | null)?.code !== 'P2025') throw err;
  throw Object.assign(new Error((err as Error).message, { cause: err }), {
    code: 'BLOCKED_TASK_CONFLICT',
  });
}

/**
 * The answer handlers resume from the newest `toStatus='awaiting_question'` row, which a hold on
 * a waiting task becomes — so it must carry the question's resume data forward.
 */
async function readPendingQuestion(tx: BlockTx, taskId: number) {
  const latest = await tx.workflowTransition.findFirst({
    where: { taskId, toStatus: 'awaiting_question' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { fromStatus: true, metadata: true },
  });
  if (!latest) return null;
  const { previousStatus, kind } = parseMetadata(latest.metadata);
  // JSON.stringify drops undefined values, so absent fields are not copied.
  return { fromStatus: latest.fromStatus, resume: { previousStatus, kind } };
}

/** Reads a stored metadata column; anything that is not a JSON object counts as empty. */
function parseMetadata(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function assertReason(input: BlockedTaskReason & { taskId: number }): void {
  if (!input.cause?.trim() || !input.reason?.trim()) {
    throw new Error(`Refusing to block task ${input.taskId} without a cause and a reason`);
  }
}
