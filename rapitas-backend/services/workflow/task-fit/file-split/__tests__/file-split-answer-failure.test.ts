/**
 * file-split-answer-failure.test（#1632）: 大きさの質問への回答の途中で保存や起票が
 * 失敗したとき、状態と記録が回答前のまま残り、再配信されず、もう一度回答できることを
 * 確かめる。停止したタスクへの回答も副作用なしに拒否する。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  filesIn,
  metaOf,
  planWith,
  researchWith,
  resetState,
  setIncludePlan,
  state,
  TASK_ID,
} from './file-split-fixture';

let stopped = false;
const redispatch = mock(async (_taskId: number) => undefined);
mock.module('../../../publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => stopped,
  publicationAborted: async () => false,
  PUBLICATION_CANCELLED_ERROR: '',
}));
mock.module('../../../../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerRedispatchAfterResume: redispatch,
  triggerReExecutionAfterAnswer: async () => undefined,
}));

const { invalidateModeConfigCache } = await import('../../../workflow-mode-config');
const { settleFirstPlanFit } = await import('../../task-fit-plan-split');
const { settleCriteriaFromResearch } = await import('../../../research-criteria-review');
const { applyQuestionAnswerByKind } =
  await import('../../../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const TWO = [...filesIn('alpha', 13), ...filesIn('beta', 13)];
const answer = (selectedKey: string) =>
  applyQuestionAnswerByKind({
    taskId: TASK_ID,
    actor: 'user',
    selections: [{ questionId: 'file_split', selectedKey }],
  });
const untouched = () => {
  expect(state.task.workflowStatus).toBe('awaiting_question');
  expect(metaOf('question_resolved')).toHaveLength(0);
  expect(redispatch).not.toHaveBeenCalled();
};

beforeEach(() => {
  resetState();
  invalidateModeConfigCache();
  redispatch.mockClear();
  stopped = false;
  state.worktree = '/wt';
  state.diff = [{ filename: 'a.ts' }];
});

describe('計画段階の keep の保存失敗', () => {
  beforeEach(async () => {
    state.files.plan = planWith(TWO);
    await settleFirstPlanFit({ taskId: TASK_ID, planContent: state.files.plan, language: 'ja' });
    expect(state.task.workflowStatus).toBe('awaiting_question');
  });

  test.each(['task_fit_split_declined', 'question_resolved'])(
    '%s の記録が失敗したら全部戻り、再回答できる',
    async (cause) => {
      state.createFails = cause;
      await expect(answer('keep')).rejects.toThrow();
      untouched();
      expect(metaOf('task_fit_split_declined')).toHaveLength(0);
      state.createFails = null;
      expect(await answer('keep')).toMatchObject({ toStatus: 'plan_created' });
      expect(metaOf('task_fit_split_declined')).toHaveLength(1);
      expect(redispatch).toHaveBeenCalledTimes(1);
    },
  );

  test('停止したタスクへの回答は副作用なしに拒否する', async () => {
    stopped = true;
    await expect(answer('keep')).rejects.toThrow();
    untouched();
    expect(metaOf('task_fit_split_declined')).toHaveLength(0);
  });
});

describe('調査段階の回答の失敗', () => {
  beforeEach(() => {
    state.task.workflowStatus = 'research_done';
    state.task.agentGenerated = true;
    setIncludePlan('standard', false);
  });

  test('split の起票が失敗したら質問待ちのまま残し、再回答で分ける', async () => {
    await settleCriteriaFromResearch(TASK_ID, researchWith({ plannedFiles: TWO }));
    state.createTaskFails = true;
    await expect(answer('split')).rejects.toThrow();
    untouched();
    state.createTaskFails = false;
    expect(await answer('split')).toMatchObject({ toStatus: 'research_done' });
    expect(state.created).toHaveLength(1);
    expect(redispatch).toHaveBeenCalledTimes(1);
  });

  test('revise の記録が失敗したら見直しの指示も残さない', async () => {
    await settleCriteriaFromResearch(TASK_ID, '# 調査\n\n本文のみ');
    const before = state.task.description;
    state.createFails = 'question_resolved';
    await expect(answer('revise')).rejects.toThrow();
    untouched();
    expect(state.task.description).toBe(before);
  });
});

describe('保留した判定への切り替えの失敗', () => {
  test('大きさの質問の記録が失敗したら回答を失敗させ、再開しない', async () => {
    state.task.workflowStatus = 'research_done';
    setIncludePlan('standard', false);
    const design = {
      id: 'd1',
      summary: '判断',
      options: [
        { key: 'A', label: 'a', consequence: 'x' },
        { key: 'B', label: 'b', consequence: 'y' },
      ],
      recommended: 'A',
      recommendedReason: 'r',
    };
    state.files.research = researchWith({ plannedFiles: TWO, openDecisions: [design] });
    await settleCriteriaFromResearch(TASK_ID, state.files.research);
    state.createFails = 'task_fit_file_split_question';
    await expect(
      applyQuestionAnswerByKind({
        taskId: TASK_ID,
        actor: 'user',
        selections: [{ questionId: 'design:d1', selectedKey: 'A' }],
      }),
    ).rejects.toThrow();
    untouched();
    expect(metaOf('task_fit_file_split_question')).toHaveLength(0);
  });
});
