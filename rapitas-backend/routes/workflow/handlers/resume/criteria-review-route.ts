/**
 * Resume / Criteria Review Route
 *
 * Applies the answer to the system's completion-criteria review question before
 * the resume. Split out of workflow-handlers-resume-dispatch.ts for file size
 * (task 2059). Not responsible for the resume itself.
 */
import { DELEGATION_MARKER_KEY } from '../../../../services/workflow/delegated-answer-marker';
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
  const resolvedMetadata = {
    ...(extraMetadata ?? {}),
    kind,
    ...(answer ? { answer } : {}),
    ...(selections?.length ? { selections } : {}),
    ...(stopOverridden ? { stopOverridden: true } : {}),
  };
  if (await applyPendingResearchFileFit({ taskId, meta, resolvedMetadata })) return true;
  // #1913: a screen change still owes the person its mocks, before the plan.
  const { raiseScreenMockAfterAnswer } =
    await import('../../../../services/workflow/screen-mock/screen-mock-settle');
  if (!(await raiseScreenMockAfterAnswer(taskId))) return false;
  // NOTE: Task 2257 — this path skips the resume, which writes the delegation mark;
  // without it the demotion check reads the answer as unreadable.
  if (extraMetadata && DELEGATION_MARKER_KEY in extraMetadata) {
    const { recordTransition } = await import('../../../../services/workflow/transition-recorder');
    // NOTE: Written after the mock rows, or the mock pause would count as this answer
    // being asked again. toStatus must not be awaiting_question: the newest such row
    // is the pause the mock answer is applied to.
    await recordTransition({
      taskId,
      fromStatus: 'awaiting_question',
      toStatus: 'research_done',
      actor: 'system',
      cause: 'question_resolved',
      phase: 'research',
      metadata: { ...resolvedMetadata, followedBy: 'screen_mock_question' },
    });
  }
  return true;
}
