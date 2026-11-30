/**
 * file-split-answer.test（#1632）: 大きさの質問への回答が、回答の入口
 * （applyQuestionAnswerByKind）から適用されることを確かめる。分けると答えたら
 * 計画を退避してから起票し、分けないと答えたら計画を残して再び聞かない。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  CRITERIA,
  filesIn,
  metaOf,
  planWith,
  resetState,
  state,
  TASK_ID,
} from './file-split-fixture';

const redispatch = mock(async (_taskId: number) => undefined);
mock.module('../../../publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => false,
  publicationAborted: async () => false,
  PUBLICATION_CANCELLED_ERROR: '',
}));
mock.module('../../../../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerRedispatchAfterResume: redispatch,
  triggerReExecutionAfterAnswer: async () => undefined,
}));

const { settleFirstPlanFit } = await import('../../task-fit-plan-split');
const { applyQuestionAnswerByKind } =
  await import('../../../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const TWO = [...filesIn('alpha', 13), ...filesIn('beta', 13)];

/** Park the task on the size question, as a save of this plan would. */
async function askAbout(files: string[], withChanges: boolean) {
  const plan = planWith(files);
  state.files.plan = plan;
  if (withChanges) {
    state.worktree = '/wt';
    state.diff = [{ filename: 'a.ts' }];
  }
  const out = await settleFirstPlanFit({ taskId: TASK_ID, planContent: plan, language: 'ja' });
  expect(out).toMatchObject({ result: 'asked', asked: true });
  expect(state.task.workflowStatus).toBe('awaiting_question');
  state.calls.length = 0;
  return plan;
}

const answer = (selectedKey: string | null, actor: 'user' | 'system' = 'user') =>
  applyQuestionAnswerByKind({
    taskId: TASK_ID,
    actor,
    answer: selectedKey ? undefined : '分けてください',
    selections: selectedKey ? [{ questionId: 'file_split', selectedKey }] : [],
  });

beforeEach(() => {
  resetState();
  redispatch.mockClear();
});

describe('大きさの質問への回答（受入条件4）', () => {
  test('split は巻き戻し→計画の退避→起票の順で、元の条件を1部目に残す', async () => {
    await askAbout(TWO, true);
    expect(await answer('split')).toMatchObject({ toStatus: 'research_done' });
    const order = ['record:task_fit_plan_split_rollback', 'archive:plan', 'createTask'];
    expect(state.calls.filter((c) => order.includes(c))).toEqual(order);
    expect(state.task.workflowStatus).toBe('research_done');
    expect(state.files.plan).toBeNull();
    expect(state.created).toHaveLength(1);
    expect(state.criteriaWrites[0]).toEqual(expect.arrayContaining(CRITERIA));
    expect(metaOf('task_fit_plan_judged').at(-1)).toMatchObject({
      result: 'split',
      basis: 'file_count_and_subsystems',
      chosenBy: 'person',
    });
    expect(metaOf('question_resolved')).toHaveLength(1);
    expect(redispatch).toHaveBeenCalledTimes(1);
  });

  test('keep は計画を残して plan_created に戻し、再判定しても聞かない', async () => {
    const plan = await askAbout(TWO, true);
    expect(await answer('keep')).toMatchObject({ toStatus: 'plan_created' });
    expect(state.task.workflowStatus).toBe('plan_created');
    expect(state.files.plan).toBe(plan);
    expect(state.created).toHaveLength(0);
    expect(metaOf('task_fit_split_declined')).toHaveLength(1);
    const again = await settleFirstPlanFit({ taskId: TASK_ID, planContent: plan, language: 'ja' });
    expect(again.result).toBeNull();
    expect(metaOf('task_fit_file_split_question')).toHaveLength(1);
  });

  test('分けられない計画の revise は計画の作り直しへ戻す', async () => {
    await askAbout(filesIn('alpha', 26), false);
    expect(state.files.question).toContain('"revise"');
    expect(await answer('revise')).toMatchObject({ toStatus: 'research_done' });
    expect(state.task.workflowStatus).toBe('research_done');
    expect(metaOf('plan_revision_requested')).toHaveLength(1);
    expect(state.created).toHaveLength(0);
  });

  test.each([
    ['選択の無い文章だけの回答', null, 'user'],
    ['system の回答', 'split', 'system'],
    ['示していない選択肢', 'revise', 'user'],
  ] as const)('%sは拒否し、状態を変えない', async (_name, key, actor) => {
    await askAbout(TWO, true);
    await expect(answer(key, actor)).rejects.toThrow();
    expect(state.task.workflowStatus).toBe('awaiting_question');
    expect(state.created).toHaveLength(0);
    expect(metaOf('question_resolved')).toHaveLength(0);
  });

  test('2回目の回答は回答済みとして拒否する', async () => {
    await askAbout(TWO, true);
    await answer('keep');
    await expect(answer('split')).rejects.toThrow();
    expect(state.created).toHaveLength(0);
  });
});
