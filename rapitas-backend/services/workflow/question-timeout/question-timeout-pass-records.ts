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
export async function readPassRecords(taskId: number, pauseId: number): Promise<PassRecords> {
  const rows = (await prisma.workflowTransition.findMany({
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
): Promise<void> {
  await prisma.workflowTransition.create({
    data: {
      taskId: task.id,
      fromStatus: 'awaiting_question',
      toStatus: QUESTION_TIMEOUT_STATUS,
      actor: 'system',
      cause: QUESTION_TIMEOUT_NOTIFIED_CAUSE,
      metadata: JSON.stringify({ pauseTransitionId: pauseId, reason }),
    },
  });
  await notifyQuestionWaitingHuman(task.id, task.title, reason, minutes).catch((err) => {
    log.warn({ err, taskId: task.id }, '[reconciler] failed to send question-waiting notice');
  });
  log.info({ taskId: task.id, reason }, '[reconciler] question left for a human — notified once');
}
