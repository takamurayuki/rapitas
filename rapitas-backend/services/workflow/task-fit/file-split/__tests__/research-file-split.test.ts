/**
 * research-file-split.test（#1632）: 計画の段階を持たない設定（全モードの
 * includePlan=false）で、目的の申告が無い調査を宣言ファイルの数とまとまりで
 * 判定することを確かめる。モードの設定は既存の getModeSettings で読む。
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  addTransition,
  filesIn,
  metaOf,
  planWith,
  researchWith,
  resetState,
  setIncludePlan,
  state,
  TASK_ID,
} from './file-split-fixture';

const { invalidateModeConfigCache } = await import('../../../workflow-mode-config');
const { settleCriteriaFromResearch } = await import('../../../research-criteria-review');

const TWO = [...filesIn('alpha', 13), ...filesIn('beta', 13)];
const MODES = ['lightweight', 'standard', 'comprehensive'] as const;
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
const settle = (md: string) => settleCriteriaFromResearch(TASK_ID, md);
const judged = () => metaOf('task_fit_file_judged');

beforeEach(() => {
  resetState();
  invalidateModeConfigCache();
  state.task.workflowStatus = 'research_done';
  state.task.agentGenerated = true;
});

describe('実効の includePlan で判定する（受入条件5）', () => {
  test.each(MODES)('%s で includePlan=false なら目的なし26ファイルを分ける', async (mode) => {
    state.task.workflowMode = mode;
    setIncludePlan(mode, false);
    expect(await settle(researchWith({ plannedFiles: TWO }))).toBe(false);
    expect(state.created).toHaveLength(1);
    expect(judged()[0]).toMatchObject({
      result: 'split',
      basis: 'file_count_and_subsystems',
      mode,
      includePlan: false,
      fileSource: 'task_fit',
    });
  });

  test.each(MODES)('%s で includePlan=true なら計画段階に任せる', async (mode) => {
    state.task.workflowMode = mode;
    setIncludePlan(mode, true);
    expect(await settle(researchWith({ plannedFiles: TWO }))).toBe(false);
    expect(state.created).toHaveLength(0);
    expect(judged()).toHaveLength(0);
  });

  test('モードが未設定なら担当選択と同じ既定（comprehensive）の設定を使う', async () => {
    state.task.workflowMode = null;
    setIncludePlan('comprehensive', false);
    await settle(researchWith({ plannedFiles: TWO }));
    expect(judged()[0]).toMatchObject({ mode: 'comprehensive', result: 'split' });
  });

  test('目安以下なら何もしない', async () => {
    setIncludePlan('standard', false);
    await settle(researchWith({ plannedFiles: filesIn('alpha', 3) }));
    expect(judged()).toHaveLength(0);
    expect(state.created).toHaveLength(0);
  });

  test('同じ調査をもう一度保存しても分割と記録は1回', async () => {
    setIncludePlan('standard', false);
    await settle(researchWith({ plannedFiles: TWO }));
    state.task.workflowStatus = 'research_done';
    await settle(researchWith({ plannedFiles: TWO }));
    expect(judged()).toHaveLength(1);
    expect(state.created).toHaveLength(1);
  });
});

describe('申告ブロックが読めない調査', () => {
  beforeEach(() => setIncludePlan('standard', false));

  test('本文の宣言から一覧を回収できれば同じ判定にかける', async () => {
    await settle(planWith(TWO));
    expect(judged()[0]).toMatchObject({
      result: 'split',
      purposeUnreadable: 'no_readable_block',
      fileSource: 'fence',
    });
  });

  test('一覧も無ければ件数を0とせず keep / revise を聞く', async () => {
    expect(await settle('# 調査\n\n本文のみ')).toBe(true);
    expect(state.task.workflowStatus).toBe('awaiting_question');
    const q = metaOf('task_fit_file_split_question')[0] as { fileSplit: Record<string, unknown> };
    expect(q).toMatchObject({ previousStatus: 'research_done' });
    expect(q.fileSplit).toMatchObject({ metrics: null, filesReadable: false });
    expect(q.fileSplit.reasons).toContain('file_list_unavailable');
    expect(state.files.question).toContain('"revise"');
    expect(state.files.question).toContain('"keep"');
  });

  test('一覧が無く質問の上限に達していれば記録だけ残す', async () => {
    for (let i = 0; i < 3; i++) {
      addTransition({ cause: 'file_saved:question', fromStatus: 'plan_approved' });
    }
    expect(await settle('# 調査\n\n本文のみ')).toBe(false);
    expect(state.task.workflowStatus).toBe('research_done');
    expect(judged()[0]).toMatchObject({ result: 'question_budget', metrics: null });
  });
});

describe('利用者のタスク', () => {
  beforeEach(() => {
    state.task.agentGenerated = false;
    setIncludePlan('standard', false);
  });

  test('改訂も設計の質問も無ければ、旧来の大きさの質問でなく件数で判定する', async () => {
    await settle(researchWith({ plannedFiles: TWO, kinds: ['a', 'b'] }));
    expect(metaOf('criteria_review_question')).toHaveLength(0);
    expect(state.created).toHaveLength(1);
  });

  test('設計の質問があれば、大きさの選択肢を出さず判定を保留して聞く', async () => {
    const md = researchWith({ plannedFiles: TWO, openDecisions: [DESIGN] });
    expect(await settle(md)).toBe(true);
    const q = metaOf('criteria_review_question')[0];
    expect(q.fileFitPending).toMatchObject({
      includePlan: false,
      purposeUnreadable: 'no_purposes',
    });
    expect(state.files.question).toContain('design:d1');
    expect(state.files.question).not.toContain('"id": "split"');
    expect(state.created).toHaveLength(0);
  });
});
