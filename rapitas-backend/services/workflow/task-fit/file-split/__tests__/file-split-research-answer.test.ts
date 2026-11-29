/**
 * file-split-research-answer.test（#1632）: 調査段階の質問への回答を、回答の入口
 * （applyQuestionAnswerByKind）から確かめる。大きさの質問の split / keep / revise と、
 * 条件・設計の質問が保留した件数の判定が回答の後に走ることを見る。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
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
  setIncludePlan('standard', false);
});

describe('調査段階の大きさの質問への回答（受入条件4・5）', () => {
  beforeEach(async () => {
    state.task.agentGenerated = true;
    withChanges();
    state.files.research = researchWith({ plannedFiles: TWO });
    expect(await settleCriteriaFromResearch(TASK_ID, state.files.research)).toBe(true);
    expect(metaOf('task_fit_file_split_question')[0]).toMatchObject({
      previousStatus: 'research_done',
    });
    state.calls.length = 0;
  });

  test('split は質問待ちのまま起票してから research_done へ戻す', async () => {
    expect(await answer('file_split', 'split')).toMatchObject({ toStatus: 'research_done' });
    expect(state.created).toHaveLength(1);
    const order = state.calls.filter((c) => c === 'createTask' || c === 'record:question_resolved');
    expect(order).toEqual(['createTask', 'record:question_resolved']);
    expect(state.calls).not.toContain('archive:plan');
    expect(state.task.workflowStatus).toBe('research_done');
    expect(redispatch).toHaveBeenCalledTimes(1);
  });

  test('keep は起票せず戻し、同じ調査をもう一度判定しても聞かない', async () => {
    expect(await answer('file_split', 'keep')).toMatchObject({ toStatus: 'research_done' });
    expect(state.created).toHaveLength(0);
    expect(metaOf('task_fit_split_declined')).toHaveLength(1);
    await settleCriteriaFromResearch(TASK_ID, state.files.research as string);
    expect(metaOf('task_fit_file_split_question')).toHaveLength(1);
    expect(state.task.workflowStatus).toBe('research_done');
  });
});

describe('一覧が読めない調査の revise', () => {
  test('見直しの指示を説明に残して research_done へ戻す', async () => {
    state.task.agentGenerated = true;
    state.files.research = '# 調査\n\n本文のみ';
    expect(await settleCriteriaFromResearch(TASK_ID, state.files.research)).toBe(true);
    expect(await answer('file_split', 'revise')).toMatchObject({ toStatus: 'research_done' });
    expect(String(state.task.description)).toContain('大きさの確認');
    expect(state.created).toHaveLength(0);
  });
});

describe('条件・設計の質問が保留した件数の判定', () => {
  beforeEach(async () => {
    state.task.agentGenerated = false;
    state.files.research = researchWith({ plannedFiles: TWO, openDecisions: [DESIGN] });
    expect(await settleCriteriaFromResearch(TASK_ID, state.files.research)).toBe(true);
    expect(metaOf('criteria_review_question')[0].fileFitPending).toBeTruthy();
  });

  test('回答の後、実装の変更が無ければ分けてから再開する', async () => {
    expect(await answer('design:d1', 'A')).toMatchObject({ toStatus: 'research_done' });
    expect(state.created).toHaveLength(1);
    expect(metaOf('task_fit_file_judged')[0]).toMatchObject({ result: 'split' });
    expect(redispatch).toHaveBeenCalledTimes(1);
  });

  test('実装の変更があれば大きさの質問に切り替え、実装へ再配信しない', async () => {
    withChanges();
    expect(await answer('design:d1', 'A')).toMatchObject({ toStatus: 'awaiting_question' });
    expect(state.task.workflowStatus).toBe('awaiting_question');
    expect(metaOf('question_resolved')[0]).toMatchObject({
      followedBy: 'task_fit_file_split_question',
    });
    expect(metaOf('task_fit_file_split_question')).toHaveLength(1);
    expect(state.created).toHaveLength(0);
    expect(redispatch).not.toHaveBeenCalled();
  });

  test('#1632 より前の質問（fileFitPending なし）も回答の後に判定する', async () => {
    const q = state.transitions.find((t) => t.cause === 'criteria_review_question');
    const meta = JSON.parse(q!.metadata) as Record<string, unknown>;
    delete meta.fileFitPending;
    q!.metadata = JSON.stringify(meta);
    await answer('design:d1', 'A');
    expect(state.created).toHaveLength(1);
  });

  test('待っている間に計画を含む設定へ変わったら、計画段階に任せる', async () => {
    setIncludePlan('standard', true);
    invalidateModeConfigCache();
    expect(await answer('design:d1', 'A')).toMatchObject({ toStatus: 'research_done' });
    expect(state.created).toHaveLength(0);
    expect(metaOf('task_fit_file_judged')).toHaveLength(0);
  });
});
