/**
 * Question Timeout Pass Records
 *
 * What the question-timeout pass has already done for a task (task 1654):
 * adoptions (the lifetime cap and "adopted for this pause") and notices
 * ("notified for this pause"), plus the once-per-pause notice itself. Split
 * out of the reconciler to keep it under the line limit. Not responsible for
 * classifying questions.
 *
 * NOTE: A notice is NOT a "handled" mark (F2 of the task 1654 bounce). It only
 * stops a second notice; the pause is classified again on every pass, so a
 * question notified while its theme was stopped is adopted once it resumes.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { notifyQuestionWaitingHuman } from '../../communication/question-timeout-notifications';
import { withTaskLifecycleLock } from '../task-lifecycle-lock';
import {
  observedQuestionWhere,
  readLatestTimeoutPause,
  type ObservedQuestionVersion,
} from '../task-fit/file-split/file-split-timeout-keep';
import {
  QUESTION_AUTO_ADOPTED_CAUSE,
  QUESTION_TIMEOUT_NOTIFIED_CAUSE,
  QUESTION_TIMEOUT_STATUS,
} from './question-hold-record';
import type { QuestionNotifyReason } from './question-timeout-classify';

const log = createLogger('workflow-reconciler');

/** What the pass did for a task. */
export interface PassRecords {
  /** Lifetime `question_auto_adopted` rows (the cap). / 自動採用の生涯件数 */
  adoptedCount: number;
  /** An adoption was recorded for this pause. / この停止記録で採用済みか */
  adoptedForPause: boolean;
  /** A notice was recorded for this pause. / この停止記録で通知済みか */
  notifiedForPause: boolean;
}

/**
 * Read the adoptions and notices of a task.
 *
 * @param taskId - Task / タスクID
 * @param pauseId - The current `awaiting_question` transition / 現在の停止記録ID
 * @returns The records / 記録
 */
export async function readPassRecords(
  taskId: number,
  pauseId: number,
  db: Pick<typeof prisma, 'workflowTransition'> = prisma,
): Promise<PassRecords> {
  const rows = (await db.workflowTransition.findMany({
    where: {
      taskId,
      cause: { in: [QUESTION_AUTO_ADOPTED_CAUSE, QUESTION_TIMEOUT_NOTIFIED_CAUSE] },
    },
    select: { cause: true, metadata: true },
  })) as { cause: string; metadata: string }[];
  const forPause = (r: { metadata: string }) => {
    try {
      return (
        (JSON.parse(r.metadata) as { pauseTransitionId?: unknown }).pauseTransitionId === pauseId
      );
    } catch {
      return false;
    }
  };
  const adopted = rows.filter((r) => r.cause === QUESTION_AUTO_ADOPTED_CAUSE);
  return {
    adoptedCount: adopted.length,
    adoptedForPause: adopted.some(forPause),
    notifiedForPause: rows.some((r) => r.cause === QUESTION_TIMEOUT_NOTIFIED_CAUSE && forPause(r)),
  };
}

/**
 * Record the notice for this pause first, then send it: at most one per pause.
 * The caller checks {@link PassRecords.notifiedForPause} before calling.
 *
 * @param task - Task id and title / タスク
 * @param pauseId - The pause the notice is for / 停止記録ID
 * @param reason - Why it is left for a human / 理由
 * @param minutes - Configured wait / 待つ時間（分）
 */
export async function notifyOnce(
  task: { id: number; title: string },
  pauseId: number,
  reason: QuestionNotifyReason,
  minutes: number,
  version?: ObservedQuestionVersion & { taskUpdatedAt: Date },
): Promise<boolean> {
  const data = {
    taskId: task.id,
    fromStatus: 'awaiting_question',
    toStatus: QUESTION_TIMEOUT_STATUS,
    actor: 'system',
    cause: QUESTION_TIMEOUT_NOTIFIED_CAUSE,
    metadata: JSON.stringify({ pauseTransitionId: pauseId, reason }),
  };
  if (version) {
    const recorded = await withTaskLifecycleLock(task.id, () =>
      prisma.$transaction(async (tx) => {
        // 回答と同じ順序で行を確保し、見回り同士と本文保存の割り込みを直列化する。
        const locked = await tx.task.updateMany({
          where: {
            id: task.id,
            workflowStatus: 'awaiting_question',
            updatedAt: version.taskUpdatedAt,
          },
          data: { updatedAt: version.taskUpdatedAt },
        });
        if (locked.count !== 1 || (await readLatestTimeoutPause(tx, task.id))?.id !== pauseId) {
          return false;
        }
        if ((await readPassRecords(task.id, pauseId, tx)).notifiedForPause) return false;
        const same = await tx.workflowFile.updateMany({
          where: observedQuestionWhere(task.id, version),
          data: { updatedAt: version.updatedAt },
        });
        if (same.count !== 1) return false;
        await tx.workflowTransition.create({ data });
        return true;
      }),
    );
    if (!recorded) return false;
  } else {
    await prisma.workflowTransition.create({ data });
  }
  await notifyQuestionWaitingHuman(task.id, task.title, reason, minutes).catch((err) => {
    log.warn({ err, taskId: task.id }, '[reconciler] failed to send question-waiting notice');
  });
  log.info({ taskId: task.id, reason }, '[reconciler] question left for a human — notified once');
  return true;
}
