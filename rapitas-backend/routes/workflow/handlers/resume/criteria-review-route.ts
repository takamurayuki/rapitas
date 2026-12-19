/**
 * Resume / Criteria Review Route
 *
 * Applies the answer to the system's completion-criteria review question before
 * the resume. Split out of workflow-handlers-resume-dispatch.ts for file size
 * (task 2059). Not responsible for the resume itself.
 */
import type { AnswerSelection } from '../workflow-handlers-resume';

/** Input of {@link applyCriteriaReviewAnswer}. */
export interface CriteriaReviewAnswer {
  taskId: number;
  meta: ReturnType<
    typeof import('../../../../services/workflow/question-kind-resolver').readQuestionMetadata
  >;
  kind: string;
  answer: string | undefined;
  selections: AnswerSelection[] | undefined;
  extraMetadata: Record<string, unknown> | undefined;
  stopOverridden: boolean;
}

/**
 * NOTE: The criteria question's 「推奨の完了条件に書き換える」 writes the rewrite
 * here, before the resume: the planner that runs next must read the new
 * criteria, not the ones the review flagged (asked 2026-11-20).
 *
 * @param input - The answer to the review question. / 見直し質問への回答
 * @returns True when another question was raised instead of resuming. / 次の質問を出したら true
 */
export async function applyCriteriaReviewAnswer(input: CriteriaReviewAnswer): Promise<boolean> {
  const { taskId, meta, kind, answer, selections, extraMetadata, stopOverridden } = input;
  const { applyCriteriaReviewSelection } =
    await import('../../../../services/workflow/research-criteria-review');
  await applyCriteriaReviewSelection(taskId, meta, selections, extraMetadata);
  // #1632: the file check this question held back runs now, before any resume.
  const { applyPendingResearchFileFit } =
    await import('../../../../services/workflow/task-fit/file-split/research-file-fit-answer');
  const switched = await applyPendingResearchFileFit({
    taskId,
    meta,
    resolvedMetadata: {
      ...(extraMetadata ?? {}),
      kind,
      ...(answer ? { answer } : {}),
      ...(selections?.length ? { selections } : {}),
      ...(stopOverridden ? { stopOverridden: true } : {}),
    },
  });
  // #1913: a screen change still owes the person its mocks, before the plan.
  const { raiseScreenMockAfterAnswer } =
    await import('../../../../services/workflow/screen-mock/screen-mock-settle');
  return switched || (await raiseScreenMockAfterAnswer(taskId));
}
