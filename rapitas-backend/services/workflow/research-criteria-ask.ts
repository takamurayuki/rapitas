/**
 * research-criteria-ask
 *
 * Stops a task on the question made from the researcher's report and records
 * what the answer is applied to (#1561). Split out of
 * research-criteria-review.ts for file size. NOT responsible for deciding
 * whether to ask, or for applying the answer.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { writeWorkflowFile } from './workflow-file-utils';
import { recordTransition } from './transition-recorder';
import { notifyIntakeQuestionPending } from '../communication/notification-service';
import { computeCriteriaRevision, type StoredCriteria } from '../task/task-criteria-revision';
import { CRITERIA_REVIEWED_CAUSE, type CriteriaReview } from './criteria-review';
import { reviewQuestion, taskFitOnlyQuestion } from './research-criteria-question';
import type { TaskFitQuestions } from './task-fit/task-fit-question';
import type { StoredTaskFit } from './task-fit/task-fit-apply';

const log = createLogger('research-criteria-review');

/** Transition causes the criteria review records. */
export const RESEARCH_CRITERIA_CAUSES = {
  reviewed: CRITERIA_REVIEWED_CAUSE,
  adopted: 'criteria_review_adopted',
  question: 'criteria_review_question',
} as const;

/** The task columns the question reads. */
export type AskedTask = {
  id: number;
  title: string;
  goals?: string | null;
  constraints?: string | null;
  acceptanceCriteria: unknown;
};

/**
 * Record a transition of the criteria review; a failure is logged, not thrown.
 *
 * @param taskId - Task / タスクID
 * @param cause - Transition cause / 遷移の原因
 * @param metadata - Transition metadata / 付帯情報
 * @param toStatus - Status moved to / 遷移先の状態
 */
export async function record(
  taskId: number,
  cause: string,
  metadata: Record<string, unknown>,
  toStatus = 'research_done',
): Promise<void> {
  await recordTransition({
    taskId,
    fromStatus: 'research_done',
    toStatus,
    actor: 'system',
    cause,
    phase: 'research',
    metadata,
  }).catch((err) => log.warn({ err, taskId, cause }, '[research-criteria] could not record'));
}

/**
 * Write the question, stop the task and keep on the pause what the answer applies.
 *
 * @param row - The task as read before asking / 質問前に読んだタスク
 * @param criteria - The criteria as they stand / 現在の受入条件
 * @param review - The review to ask about; null asks only about the task fit / 点検結果
 * @param fitQuestions - Task-fit questions of the same stop / 同時に聞く判定の質問
 * @param storedFit - Task-fit judgement the answer applies / 回答で適用する判定
 * @param openItems - Items research could not settle / 未確定事項
 * @param extra - Extra metadata of the pause / 追加の付帯情報
 */
export async function ask(
  row: AskedTask,
  criteria: string[],
  review: CriteriaReview | null,
  fitQuestions: TaskFitQuestions,
  storedFit: StoredTaskFit | null,
  openItems: string[],
  extra: Record<string, unknown> = {},
): Promise<void> {
  await writeWorkflowFile(
    row.id,
    'question',
    review
      ? reviewQuestion(row.title, criteria, review, openItems, fitQuestions)
      : taskFitOnlyQuestion(row.title, fitQuestions),
  );
  await prisma.task.update({
    where: { id: row.id },
    data: { workflowStatus: 'awaiting_question', updatedAt: new Date() },
  });
  // NOTE: resume, not spec_change. A spec_change answer archives and resets
  // to draft, which would run the research again; here the research stands
  // and the answer returns to research_done, before the plan.
  await record(
    row.id,
    RESEARCH_CRITERIA_CAUSES.question,
    {
      previousStatus: 'research_done',
      kind: 'execution_continuation',
      findings: review?.findings ?? [],
      // Kept for applyCriteriaReviewSelection: the button applies this rewrite.
      proposedCriteria: review?.proposed ?? [],
      // Task 2058: an automatic answer applies the rewrite only to the version it was made from.
      criteriaRevision: computeCriteriaRevision(row as StoredCriteria),
      ...(storedFit ? { taskFit: storedFit } : {}),
      ...extra,
    },
    'awaiting_question',
  );
  await notifyIntakeQuestionPending({ taskId: row.id, taskTitle: row.title }).catch(() => {});
}
