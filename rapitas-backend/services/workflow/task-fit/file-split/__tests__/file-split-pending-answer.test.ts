/**
 * file-split-pending-answer.test（#1632）: 条件・設計の質問が保留した件数の判定の、
 * 回答の途中で起きる割り込みと失敗を確かめる。調査本文が読めない、質問の切り替えの
 * 保存に失敗する、条件の書き換えの後に分ける、検出の直前に状態が動く、分割の後で
 * 復帰の記録に失敗する、の各場面。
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
const REWRITE = ['新しい条件1', '新しい条件2'];
const REVIEW =
  '\n\n```json criteria-review\n' +
  JSON.stringify({
    verdict: 'revise',
    findings: [{ index: 0, kind: 'ambiguous', problem: '読み方が割れる' }],
    proposed: REWRITE,
  }) +
  '\n```\n';
const answer = (selections: { questionId: string; selectedKey: string }[]) =>
  applyQuestionAnswerByKind({ taskId: TASK_ID, actor: 'user', selections });
const design = () => answer([{ questionId: 'design:d1', selectedKey: 'A' }]);
const withChanges = () => {
  state.worktree = '/wt';
  state.diff = [{ filename: 'a.ts' }];
};

/** A person's task parked on a design question that held the file check back. */
async function parkOnDesign(extra = '') {
  state.files.research = researchWith({ plannedFiles: TWO, openDecisions: [DESIGN] }) + extra;
  expect(await settleCriteriaFromResearch(TASK_ID, state.files.research)).toBe(true);
  expect(metaOf('criteria_review_question')[0].fileFitPending).toBeTruthy();
}

beforeEach(() => {
  resetState();
  invalidateModeConfigCache();
  redispatch.mockClear();
  state.task.workflowStatus = 'research_done';
  state.task.agentGenerated = false;
  setIncludePlan('standard', false);
});

describe('調査本文が読めないときの保留判定（R1）', () => {
  test('保存済みの入力で判定し、実装の変更があれば大きさの質問に切り替える', async () => {
    await parkOnDesign();
    withChanges();
    state.files.research = null;
    expect(await design()).toMatchObject({ toStatus: 'awaiting_question' });
    expect(metaOf('task_fit_file_split_question')).toHaveLength(1);
    expect(redispatch).not.toHaveBeenCalled();
  });

  test('保存済みの入力で判定し、変更が無ければ分けてから再開する', async () => {
    await parkOnDesign();
    state.files.research = null;
    expect(await design()).toMatchObject({ toStatus: 'research_done' });
    expect(state.created).toHaveLength(1);
    expect(metaOf('task_fit_file_judged')[0]).toMatchObject({ result: 'split' });
  });

  const corruptPending = () => {
    const q = state.transitions.find((t) => t.cause === 'criteria_review_question');
    const meta = JSON.parse(q!.metadata) as Record<string, unknown>;
    q!.metadata = JSON.stringify({ ...meta, fileFitPending: { files: 'x', fileSource: 'bogus' } });
    state.files.research = null;
  };

  test('保存済みの入力が壊れ本文も無ければ、一覧不明として聞き、再開しない（R4）', async () => {
    await parkOnDesign();
    corruptPending();
    expect(await design()).toMatchObject({ toStatus: 'awaiting_question' });
    const q = metaOf('task_fit_file_split_question')[0] as { fileSplit: Record<string, unknown> };
    expect(q.fileSplit).toMatchObject({ metrics: null, filesReadable: false });
    expect(q.fileSplit.reasons).toContain('file_list_unavailable');
    expect(state.created).toHaveLength(0);
    expect(redispatch).not.toHaveBeenCalled();
  });

  test('同じ場面で質問の上限に達していれば、記録だけ残して再開する（R4）', async () => {
    await parkOnDesign();
    corruptPending();
    for (let i = 0; i < 3; i++) {
      addTransition({ cause: 'file_saved:question', fromStatus: 'plan_approved' });
    }
    expect(await design()).toMatchObject({ toStatus: 'research_done' });
    expect(metaOf('task_fit_file_judged')[0]).toMatchObject({
      result: 'question_budget',
      metrics: null,
    });
    expect(state.created).toHaveLength(0);
  });

  test('読めなくても、待つ間に計画を含む設定へ変われば計画段階に任せる', async () => {
    await parkOnDesign();
    state.files.research = null;
    setIncludePlan('standard', true);
    invalidateModeConfigCache();
    expect(await design()).toMatchObject({ toStatus: 'research_done' });
    expect(metaOf('task_fit_file_judged')).toHaveLength(0);
  });
});

describe('質問の切り替えの保存失敗（R2）', () => {
  test('記録が失敗したら質問の本文も回答前に戻す', async () => {
    await parkOnDesign();
    const before = state.files.question;
    withChanges();
    state.createFails = 'task_fit_file_split_question';
    await expect(design()).rejects.toThrow();
    expect(state.files.question).toBe(before);
    expect(state.files.question).toContain('design:d1');
    expect(state.task.workflowStatus).toBe('awaiting_question');
    expect(metaOf('question_resolved')).toHaveLength(0);
    expect(redispatch).not.toHaveBeenCalled();
  });
});

describe('条件の書き換えと割り込み（R3）', () => {
  test('書き換えを選んだ後の判定は、書き換えた条件を1部目に残して分ける', async () => {
    await parkOnDesign(REVIEW);
    expect(state.files.question).toContain('"criteria"');
    await answer([
      { questionId: 'criteria', selectedKey: 'adopt' },
      { questionId: 'design:d1', selectedKey: 'A' },
    ]);
    expect(state.created).toHaveLength(1);
    expect(state.criteriaWrites.at(-1)).toEqual(expect.arrayContaining(REWRITE));
    expect(String(state.created[0].description)).toContain('新しい条件1');
  });

  test('実装の変更の確認の直前に状態が動いたら分けない', async () => {
    state.task.agentGenerated = true;
    state.worktree = null;
    state.beforeProbe = () => {
      state.task.workflowStatus = 'in_progress';
    };
    await settleCriteriaFromResearch(TASK_ID, researchWith({ plannedFiles: TWO }));
    expect(state.created).toHaveLength(0);
    expect(metaOf('task_fit_file_judged')[0]).toMatchObject({ result: 'status_moved' });
  });

  test('分割の後で復帰の記録が失敗しても、再回答で後続を二重に作らない', async () => {
    state.task.agentGenerated = true;
    withChanges();
    await settleCriteriaFromResearch(TASK_ID, researchWith({ plannedFiles: TWO }));
    state.createFails = 'question_resolved';
    const split = () => answer([{ questionId: 'file_split', selectedKey: 'split' }]);
    await expect(split()).rejects.toThrow();
    expect(state.created).toHaveLength(1);
    expect(state.task.workflowStatus).toBe('awaiting_question');
    state.createFails = null;
    expect(await split()).toMatchObject({ toStatus: 'research_done' });
    expect(state.created).toHaveLength(1);
    expect(redispatch).toHaveBeenCalledTimes(1);
  });
});
