/**
 * file-split-interruptions.test（#1632）: 計画の「状態と割り込み」の表で、まだ専用の
 * 試験が無かった場面を確かめる。調査段階の判定の同時実行、上限の確認と質問の保存の
 * 間に別の質問が入る、本文の書き込みと状態の更新の失敗、通知の失敗、条件の適用直後の
 * 例外、後続の一部だけ起票できた分割の再回答。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  addTransition,
  filesIn,
  metaOf,
  researchWith,
  resetState,
  setIncludePlan,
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

const { invalidateModeConfigCache } = await import('../../../workflow-mode-config');
const { settleCriteriaFromResearch } = await import('../../../research-criteria-review');
const { applyQuestionAnswerByKind } =
  await import('../../../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const TWO = [...filesIn('alpha', 13), ...filesIn('beta', 13)];
const THREE = ['a', 'b', 'c'].flatMap((s) => filesIn(s, 1));
const DESIGN = {
  id: 'd1',
  summary: '設計の判断',
  options: [
    { key: 'A', label: '案A', consequence: 'A の帰結' },
    { key: 'B', label: '案B', consequence: 'B の帰結' },
  ],
  recommended: 'A',
  recommendedReason: '理由',
};
const settle = (files = TWO) =>
  settleCriteriaFromResearch(TASK_ID, researchWith({ plannedFiles: files }));
const answer = (questionId: string, selectedKey: string) =>
  applyQuestionAnswerByKind({
    taskId: TASK_ID,
    actor: 'user',
    selections: [{ questionId, selectedKey }],
  });
const withChanges = () => {
  state.worktree = '/wt';
  state.diff = [{ filename: 'a.ts' }];
};

beforeEach(() => {
  resetState();
  invalidateModeConfigCache();
  redispatch.mockClear();
  state.task.workflowStatus = 'research_done';
  state.task.agentGenerated = true;
  setIncludePlan('standard', false);
});

describe('調査段階の判定の割り込み', () => {
  test('同じ調査の判定が同時に2回走っても、分割と記録は1回', async () => {
    await Promise.all([settle(), settle()]);
    expect(state.created).toHaveLength(1);
    expect(metaOf('task_fit_file_judged')).toHaveLength(1);
  });

  test('上限の確認の後で別の質問が入り上限に達したら、聞かずに記録だけ残す', async () => {
    withChanges();
    state.onRead = (type) => {
      if (type !== 'question') return;
      state.onRead = null;
      for (let i = 0; i < 3; i++) {
        addTransition({ cause: 'file_saved:question', fromStatus: 'plan_approved' });
      }
    };
    expect(await settle()).toBe(false);
    expect(metaOf('task_fit_file_split_question')).toHaveLength(0);
    expect(metaOf('task_fit_file_judged')[0]).toMatchObject({ result: 'question_budget' });
    expect(state.task.workflowStatus).toBe('research_done');
  });

  test('状態の更新が0件なら、書いた本文を前の本文に戻す', async () => {
    withChanges();
    state.files.question = '前の質問';
    state.casCount = 0;
    await settle();
    expect(state.files.question).toBe('前の質問');
    expect(metaOf('task_fit_file_split_question')).toHaveLength(0);
    expect(metaOf('task_fit_file_judged')[0]).toMatchObject({ result: 'status_moved' });
  });

  test('本文の書き込みが失敗したら、質問待ちにも記録にもしない', async () => {
    withChanges();
    state.files.question = '前の質問';
    state.writeFails = 'question';
    await settle();
    expect(state.task.workflowStatus).toBe('research_done');
    expect(state.files.question).toBe('前の質問');
    expect(metaOf('task_fit_file_split_question')).toHaveLength(0);
  });

  test('通知が失敗しても質問待ちのまま残る', async () => {
    withChanges();
    state.notifyFails = true;
    expect(await settle()).toBe(true);
    expect(state.task.workflowStatus).toBe('awaiting_question');
    expect(metaOf('task_fit_file_split_question')).toHaveLength(1);
  });
});

describe('回答の途中の割り込み', () => {
  test('条件の適用の直後に読み取りが失敗したら、回答を失敗させ、再回答で判定する', async () => {
    state.task.agentGenerated = false;
    state.files.research = researchWith({ plannedFiles: TWO, openDecisions: [DESIGN] });
    expect(await settleCriteriaFromResearch(TASK_ID, state.files.research)).toBe(true);
    state.onTaskRead = (args) => {
      const select = (args as { select?: Record<string, unknown> } | undefined)?.select;
      if (!select?.workflowMode) return;
      state.onTaskRead = null;
      throw new Error('db down');
    };
    await expect(answer('design:d1', 'A')).rejects.toThrow();
    expect(state.task.workflowStatus).toBe('awaiting_question');
    expect(metaOf('question_resolved')).toHaveLength(0);
    expect(redispatch).not.toHaveBeenCalled();
    expect(await answer('design:d1', 'A')).toMatchObject({ toStatus: 'research_done' });
    expect(state.created).toHaveLength(1);
  });

  test('後続の一部だけ起票できた分割は、再回答で残りだけ起票する', async () => {
    withChanges();
    expect(await settle(THREE)).toBe(true);
    state.createTaskFailAt = 1;
    await expect(answer('file_split', 'split')).rejects.toThrow();
    expect(state.created).toHaveLength(1);
    expect(state.task.workflowStatus).toBe('awaiting_question');
    expect(redispatch).not.toHaveBeenCalled();
    state.createTaskFailAt = null;
    expect(await answer('file_split', 'split')).toMatchObject({ toStatus: 'research_done' });
    expect(state.created).toHaveLength(2);
    expect(redispatch).toHaveBeenCalledTimes(1);
  });
});
