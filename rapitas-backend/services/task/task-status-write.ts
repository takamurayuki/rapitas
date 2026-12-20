/**
 * task-status-write
 *
 * The status write of updateTask: one batch transaction for a terminal status
 * (the task update, the theme's currentTaskId release and — for a completion —
 * the deliverable completion record of notes stage 1), or the plain update
 * when the client has no `$transaction`.
 *
 * Not responsible for deciding the update's fields — task-mutations builds them.
 */
import { createLogger } from '../../config/logger';
import type { PrismaClient } from '../../generated/prisma-postgres';
import {
  releaseCompanionSlotsOf,
  releaseCurrentArgs,
  releaseCurrentTaskIfMatches,
  releaseThemeCurrentOnTerminal,
} from './task-terminal-current-release';
import {
  completionRecordBatchOps,
  onTaskCompleted,
} from '../notes/deliverables/deliverable-completion';
import { closeQuestionForCancelledTask } from './cancelled-question-close';
import { buildInboxInvalidation } from '../supervision/decision-inbox-ownership';

const log = createLogger('task-status-write');

type PrismaInstance = InstanceType<typeof PrismaClient>;

/** A manual completion this update performs, if any. */
export interface ManualCompletion {
  /** true when the task moves to done from another status. */
  completing: boolean;
  /** The one time written to completedAt, updatedAt and the record. */
  completionAt: Date;
  workspaceId: number | null;
  /**
   * `autoRunExcluded` when the person set it explicitly; undefined when the
   * update leaves it alone. A set value writes the decision inbox's
   * invalidation mark in the same transaction as the task update (task 1537),
   * so the flag never changes without the record that a person took it over.
   */
  explicitAutoRunExcluded?: boolean;
  /** Label of the human source that sent the update, when the route resolved one. */
  humanSource?: string;
}

/**
 * Write the task update, atomically with the release and the completion record.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Task being updated / 更新するタスクID
 * @param updateArgs - The task.update arguments / task.update の引数
 * @param status - The new status, if changed / 新しい status
 * @param completion - The manual completion, if this is one / 手動完了の情報
 */
export async function writeTaskStatusUpdate(
  prisma: PrismaInstance,
  taskId: number,
  updateArgs: Parameters<PrismaInstance['task']['update']>[0],
  status: string | undefined,
  completion: ManualCompletion,
): Promise<void> {
  const { completing, completionAt, workspaceId, explicitAutoRunExcluded, humanSource } =
    completion;
  const invalidation =
    explicitAutoRunExcluded === undefined
      ? null
      : await buildInboxInvalidation(
          prisma,
          taskId,
          explicitAutoRunExcluded,
          'PATCH /tasks/:id',
          humanSource,
        );
  const invalidationOps = invalidation ? [prisma.assistantAction.create(invalidation)] : [];
  // NOTE: atomic by design (acceptance 1) — a failed release also fails the status update.
  // Terminal status: release the theme's currentTaskId in the SAME transaction (task 1009).
  if ((status === 'done' || status === 'cancelled') && typeof prisma.$transaction === 'function') {
    if (typeof prisma.themeAutoRun.findMany === 'function') {
      const recorded = await prisma.$transaction(async (tx) => {
        await tx.task.update(updateArgs);
        // NOTE: The person's mark goes in this transaction too (task 1537). It was only in
        // the batch branch below, so a terminal status with the flag lost the mark once
        // this interactive branch became the real client's path.
        if (invalidation) await tx.assistantAction.create(invalidation);
        await releaseCurrentTaskIfMatches(tx, taskId, status === 'done' ? 'completed' : 'released');
        // A cancelled task must not stay on awaiting_question; same transaction as the status.
        if (status === 'cancelled') await closeQuestionForCancelledTask(tx, taskId);
        const ops =
          completing && tx.taskDeliverableCompletion
            ? completionRecordBatchOps(
                tx as PrismaInstance,
                taskId,
                workspaceId,
                'manual',
                completionAt,
              )
            : [];
        await Promise.all(ops);
        return ops.length > 0;
      });
      if (completing)
        onTaskCompleted(taskId, 'manual', { recorded, completedAt: completionAt, db: prisma });
      return;
    }
    // Notes stage 1: a client without the record delegate (a stand-in) gets no
    // record ops and falls back to the after-the-fact write below.
    const recordOps =
      completing && prisma.taskDeliverableCompletion
        ? completionRecordBatchOps(prisma, taskId, workspaceId, 'manual', completionAt)
        : [];
    // Batch form: PrismaPromises are lazy, so nothing runs until $transaction executes them.
    await prisma.$transaction([
      prisma.task.update(updateArgs),
      prisma.themeAutoRun.updateMany(releaseCurrentArgs(taskId)),
      ...recordOps,
      ...invalidationOps,
    ]);
    // Task 1552: a companion slot lives in JSON, which a batch transaction
    // cannot edit by value; freed right after (best effort, never throws).
    await releaseCompanionSlotsOf(prisma, taskId);
    // NOTE: A batch cannot hold a conditional read-then-archive, so this runs right after it
    // (best effort); the boot repair picks up anything this misses.
    if (status === 'cancelled') await closeCancelledQuestionBestEffort(prisma, taskId);
    if (completing) {
      onTaskCompleted(taskId, 'manual', {
        recorded: recordOps.length > 0,
        completedAt: completionAt,
        db: prisma,
      });
    }
    return;
  }
  if (invalidationOps.length > 0 && typeof prisma.$transaction === 'function') {
    // Task row first, so the person's mark is ordered after any inbox mark already committed.
    await prisma.$transaction([prisma.task.update(updateArgs), ...invalidationOps]);
  } else {
    await prisma.task.update(updateArgs);
  }
  await releaseThemeCurrentOnTerminal(prisma, taskId, status);
  if (completing) {
    onTaskCompleted(taskId, 'manual', { recorded: false, completedAt: completionAt, db: prisma });
  }
}

async function closeCancelledQuestionBestEffort(
  prisma: PrismaInstance,
  taskId: number,
): Promise<void> {
  try {
    await prisma.$transaction((tx) => closeQuestionForCancelledTask(tx, taskId));
  } catch (err) {
    log.warn({ err, taskId }, 'Failed to close the question of a cancelled task');
  }
}
