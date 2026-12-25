/**
 * Resume / Criteria Review Route
 *
 * Applies the answer to the system's completion-criteria review question before
 * the resume. Split out of workflow-handlers-resume-dispatch.ts for file size
 * (task 2059). Not responsible for the resume itself.
 */
import { DELEGATION_MARKER_KEY } from '../../../../services/workflow/delegated-answer-marker';
import type { TransitionActor } from '../../../../services/workflow/transition-recorder';
import type { AnswerSelection } from '../workflow-handlers-resume';

/** Input of {@link applyCriteriaReviewAnswer}. */
export interface CriteriaReviewAnswer {
  taskId: number;
  /** Who answered; 'system' when omitted. / 回答者 */
  actor?: TransitionActor;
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
 * @returns True when another question was raised instead of resuming, 'draft'
 *   when the research held back for this answer was rejected. / 次の質問を出したら true、調査が不合格なら 'draft'
 */
export async function applyCriteriaReviewAnswer(
  input: CriteriaReviewAnswer,
): Promise<boolean | 'draft'> {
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
  // NOTE: Task 2308 — the critic waited for these criteria. Judged before the file
  // check so a rejected report is not split from.
  if (meta?.criticPending === true) {
    const { critiqueAnsweredResearch } =
      await import('../../../../services/workflow/criteria-critic-deferral');
    const { judgeSettledResearch } = await import('../file-save/critic-gate');
    if (await critiqueAnsweredResearch(taskId, judgeSettledResearch(taskId))) {
      await recordRejectedAnswer(input, resolvedMetadata);
      return 'draft';
    }
  }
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

/**
 * Keep the answer of a question whose research was rejected: the task stays at
 * draft and is not resumed, the gate having already scheduled the re-run.
 */
async function recordRejectedAnswer(
  input: CriteriaReviewAnswer,
  resolvedMetadata: Record<string, unknown>,
): Promise<void> {
  const { taskId, actor = 'system', answer } = input;
  let questionExcerpt = '';
  if (answer) {
    const { readWorkflowFile, writeWorkflowFile } =
      await import('../../../../services/workflow/workflow-file-utils');
    const question = (await readWorkflowFile(taskId, 'question')) ?? '';
    questionExcerpt = question.slice(0, 500);
    await writeWorkflowFile(taskId, 'question', `${question}\n\n## 回答\n${answer}`).catch(
      () => {},
    );
  }
  const text = answer?.trim();
  const { restoreStatusWithAnswer } = await import('../workflow-handlers-resume-operator-input');
  await restoreStatusWithAnswer({
    taskId,
    fromStatus: 'awaiting_question',
    toStatus: 'draft',
    actor,
    cause: 'question_resolved',
    metadata: {
      ...resolvedMetadata,
      followedBy: 'research_critic',
      ...(actor === 'user' && text ? { operatorAnswer: { answer: text, questionExcerpt } } : {}),
    },
  });
}
