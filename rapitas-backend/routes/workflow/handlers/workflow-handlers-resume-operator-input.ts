/**
 * Workflow Handlers / Resume Operator Input
 *
 * Keeps what a person typed when answering a resume question: either as a
 * constraint on later plans, or — for the plan/decision question — as an
 * override or a revision instruction. Choosing the status to resume to belongs
 * to workflow-handlers-resume-continuation.ts.
 */
import { prisma } from '../../../config';
import { NotFoundError } from '../../../middleware/error-handler';
import type { TransitionActor } from '../../../services/workflow/transition-recorder';
import { readQuestionMetadata } from '../../../services/workflow/question-kind-resolver';
import { PLAN_DECISION_QUESTION_CAUSE } from '../../../services/workflow/plan-decision/plan-decision-causes';

/** Input to {@link recordOperatorInput}. */
export interface OperatorInputParams {
  taskId: number;
  actor: TransitionActor;
  answer?: string;
  selections?: { questionId: string; selectedKey: string | null }[];
  /** Head of question.md, so a bare "A" stays understandable. / 質問の抜粋 */
  questionExcerpt: string;
  /** The transition that raised the pause. / 質問を起こした遷移 */
  pause: { cause?: string | null; metadata?: unknown } | null;
  /** Who answered; recorded with a `keep` override. / 回答元ラベル */
  sourceLabel?: unknown;
}

/** What the resume must still do with the person's input. */
export interface OperatorInput {
  /** Merged into the `question_resolved` metadata. / 遷移に足す項目 */
  metadata: { operatorAnswer?: { answer: string; questionExcerpt: string } };
  /** Set when the plan must go back to the planner. / 計画を直す指示 */
  reviseInstruction: string | null;
}

/**
 * Classify the answer, recording a `keep` override at once. Call BEFORE the
 * task status moves, so an approval attempt that sees the resumed status also
 * sees the override. The returned metadata is recorded by the caller.
 *
 * @param params - Answer, who gave it and the pause it replies to. / 回答と回答元と質問
 * @returns Metadata to record and any revision to send back. / 記録内容と修正指示
 */
export async function recordOperatorInput(params: OperatorInputParams): Promise<OperatorInput> {
  const { taskId, actor, answer, selections, questionExcerpt, pause, sourceLabel } = params;
  const text = answer?.trim();
  if (pause?.cause !== PLAN_DECISION_QUESTION_CAUSE) {
    const operatorAnswer =
      actor === 'user' && text ? { operatorAnswer: { answer: text, questionExcerpt } } : {};
    return { metadata: operatorAnswer, reviseInstruction: null };
  }
  // The decision question's own answer is not a new decision.
  const { applyPlanDecisionAnswer } =
    await import('../../../services/workflow/plan-decision/plan-decision-question');
  const outcome = await applyPlanDecisionAnswer({
    taskId,
    actor,
    answer,
    selections,
    questionMeta: readQuestionMetadata(pause.metadata),
    sourceLabel: typeof sourceLabel === 'string' ? sourceLabel : undefined,
  });
  return {
    metadata: {},
    reviseInstruction: outcome === 'revise_free_text' ? (text ?? null) : null,
  };
}

/**
 * Move the task out of the pause and record the answer in one transaction, so
 * neither exists without the other and a failed write keeps the question open.
 *
 * @param row - The `question_resolved` transition to write. / 回答を持つ遷移
 * @throws Whatever the database write throws; the pause then remains. / 保存失敗
 */
export async function restoreStatusWithAnswer(row: {
  taskId: number;
  fromStatus: string;
  toStatus: string;
  actor: TransitionActor;
  cause: string;
  metadata: Record<string, unknown>;
}): Promise<void> {
  const { metadata, ...columns } = row;
  await prisma.$transaction(async (tx) => {
    await tx.workflowTransition.create({
      data: { ...columns, metadata: JSON.stringify(metadata) },
    });
    await tx.task.update({
      where: { id: row.taskId },
      data: { workflowStatus: row.toStatus, updatedAt: new Date() },
    });
  });
}

/**
 * Roll the just-resumed plan back to the planner with the person's text as the
 * instruction.
 *
 * @param taskId - Resumed task. / 対象タスク
 * @param instruction - The person's free text. / 修正指示
 * @param sourceLabel - Who answered. / 回答元ラベル
 * @throws {NotFoundError} The task no longer exists. / タスクがない
 */
export async function sendBackToPlanner(
  taskId: number,
  instruction: string,
  sourceLabel: unknown,
): Promise<void> {
  const { persistPlanRevisionCore, mapAnswerSourceLabelToRevisionSource } =
    await import('../../../services/workflow/plan-revision-persistence');
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { updatedAt: true, workflowStatus: true },
  });
  if (!task) throw new NotFoundError('Task not found');
  await persistPlanRevisionCore(prisma, {
    taskId,
    expectedUpdatedAt: task.updatedAt,
    expectedWorkflowStatus: task.workflowStatus,
    instruction,
    source: mapAnswerSourceLabelToRevisionSource(
      typeof sourceLabel === 'string' ? sourceLabel : 'ユーザー選択',
    ),
  });
}
