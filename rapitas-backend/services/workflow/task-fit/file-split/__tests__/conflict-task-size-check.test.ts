/**
 * conflict-task-size-check.test（#1856）: 自動起票の競合解消タスクは、大きさの確認
 * （質問と分割）を調査後・回答後・計画後のどの入口でも受けないことを確かめる。
 * 完了条件の書き直しと設計の質問、ふつうのタスクの扱いは従来どおり。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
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
  type Transition,
} from './file-split-fixture';

const failRecord = { cause: null as string | null };
mock.module('../../../transition-recorder', () => ({
  recordTransition: async (t: { cause: string; metadata?: Record<string, unknown> }) => {
    if (failRecord.cause === t.cause) throw new Error('record failed');
    addTransition({ ...t, metadata: JSON.stringify(t.metadata ?? {}) } as Transition);
  },
}));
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
const { settleFirstPlanFit } = await import('../../task-fit-plan-split');
const { applyQuestionAnswerByKind } =
  await import('../../../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const TITLE = 'PR #12 の競合を解消';
const BODY_ONLY = '# 調査\n\n本文のみ';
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
const REVIEW =
  '\n\n```json criteria-review\n' +
  JSON.stringify({
    verdict: 'revise',
    findings: [{ index: 0, kind: 'ambiguous', problem: '読み方が割れる' }],
    proposed: ['新しい条件1'],
  }) +
  '\n```\n';

const settle = (md: string) => settleCriteriaFromResearch(TASK_ID, md);
const asConflictTask = () => {
  state.task.title = TITLE;
  state.task.githubPrId = 12;
};

/** No question, no follow-up and no size judgement of any kind. */
function expectNoSizeCheck() {
  expect(state.task.workflowStatus).toBe('research_done');
  expect(state.files.question).toBeUndefined();
  expect(metaOf('task_fit_file_split_question')).toHaveLength(0);
  expect(metaOf('task_fit_file_judged')).toHaveLength(0);
  expect(metaOf('criteria_review_question')).toHaveLength(0);
  expect(state.created).toHaveLength(0);
}

const expectExemptRecord = () =>
  expect(metaOf('task_fit_judged')[0]).toMatchObject({
    stage: 'research',
    result: 'exempt',
    reasons: ['conflict_resolution_task'],
  });

beforeEach(() => {
  resetState();
  invalidateModeConfigCache();
  redispatch.mockClear();
  failRecord.cause = null;
  state.task.workflowStatus = 'research_done';
  state.task.workflowMode = 'lightweight';
  state.task.agentGenerated = false;
  state.task.autoCreatedFromBacklog = false;
  setIncludePlan('lightweight', false);
});

describe('境界の表', () => {
  test('1855の形は大きさの質問を出さない', async () => {
    asConflictTask();
    expect(await settle(BODY_ONLY)).toBe(false);
    expectNoSizeCheck();
    expectExemptRecord();
  });

  test('競合解消は26件の一覧があっても質問も分割もしない', async () => {
    asConflictTask();
    expect(await settle(researchWith({ plannedFiles: TWO }))).toBe(false);
    expectNoSizeCheck();
    expectExemptRecord();
  });

  test('ふつうのタスクは申告も一覧も無ければ質問する', async () => {
    expect(await settle(BODY_ONLY)).toBe(true);
    expect(state.task.workflowStatus).toBe('awaiting_question');
    expect(metaOf('task_fit_file_split_question')).toHaveLength(1);
  });

  test('自動起票の印が無ければ題名が同じでも質問する', async () => {
    state.task.title = TITLE;
    state.task.githubPrId = null;
    expect(await settle(BODY_ONLY)).toBe(true);
    expect(state.task.workflowStatus).toBe('awaiting_question');
    expect(metaOf('task_fit_file_split_question')).toHaveLength(1);
  });
});

describe('調査後の他の大きさの判定', () => {
  beforeEach(asConflictTask);

  test('競合解消は目的が2つでも分割しない', async () => {
    const purpose = (id: string, subsystem: string, criteria: string[]) => ({
      id,
      title: id,
      scope: id,
      files: filesIn(subsystem, 2),
      acceptanceCriteria: criteria,
      dependsOn: [],
    });
    const md = researchWith({
      plannedFiles: [...filesIn('alpha', 2), ...filesIn('beta', 2)],
      purposes: [purpose('p1', 'alpha', ['条件A', '条件B']), purpose('p2', 'beta', ['条件C'])],
    });
    expect(await settle(md)).toBe(false);
    expectNoSizeCheck();
    expectExemptRecord();
  });

  test('競合解消に旧来の大きさの質問を出さない', async () => {
    setIncludePlan('lightweight', true);
    const md = researchWith({
      plannedFiles: filesIn('alpha', 16),
      kinds: ['api', 'screen', 'workflow'],
    });
    expect(await settle(md)).toBe(false);
    expectNoSizeCheck();
    expectExemptRecord();
  });

  test.each([false, true])('競合解消でも設計の質問は出す（includePlan=%p）', async (plan) => {
    setIncludePlan('lightweight', plan);
    const md = researchWith({
      plannedFiles: filesIn('alpha', 16),
      kinds: ['api', 'screen', 'workflow'],
      openDecisions: [DESIGN],
    });
    expect(await settle(md)).toBe(true);
    expect(state.files.question).toContain('design:d1');
    expect(state.files.question).not.toContain('"id": "split"');
    expect(metaOf('criteria_review_question')[0].fileFitPending).toBeUndefined();
    expectExemptRecord();
  });

  test('競合解消でも完了条件の書き直しは聞く', async () => {
    expect(await settle(BODY_ONLY + REVIEW)).toBe(true);
    expect(state.task.workflowStatus).toBe('awaiting_question');
    expect(state.files.question).toContain('"criteria"');
    expect(metaOf('criteria_review_question')[0].fileFitPending).toBeUndefined();
    expect(metaOf('task_fit_file_split_question')).toHaveLength(0);
  });

  test('同じ調査を同時に2回判定しても質問も分割もしない', async () => {
    const md = researchWith({ plannedFiles: TWO });
    expect(await Promise.all([settle(md), settle(md)])).toEqual([false, false]);
    expectNoSizeCheck();
  });

  test('除外の記録に失敗しても質問を出さず進む', async () => {
    failRecord.cause = 'task_fit_judged';
    expect(await settle(BODY_ONLY)).toBe(false);
    expectNoSizeCheck();
  });
});

describe('回答後と計画後の入口', () => {
  test('競合解消の回答後は保留した判定をしない', async () => {
    // A question saved before this change: parked as an ordinary task would be.
    state.files.research = researchWith({ plannedFiles: TWO, openDecisions: [DESIGN] });
    expect(await settle(state.files.research)).toBe(true);
    expect(metaOf('criteria_review_question')[0].fileFitPending).toBeTruthy();
    asConflictTask();

    const answered = await applyQuestionAnswerByKind({
      taskId: TASK_ID,
      actor: 'user',
      selections: [{ questionId: 'design:d1', selectedKey: 'A' }],
    });

    expect(answered).toMatchObject({ toStatus: 'research_done' });
    expect(metaOf('task_fit_file_judged')).toHaveLength(0);
    expect(metaOf('task_fit_file_split_question')).toHaveLength(0);
    expect(state.created).toHaveLength(0);
    expect(redispatch).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['申告なし', BODY_ONLY],
    ['申告あり', researchWith({ plannedFiles: TWO })],
  ])('競合解消の計画後は分割しない（%s）', async (_name, research) => {
    asConflictTask();
    state.task.workflowStatus = 'plan_created';
    state.files.research = research;
    const planContent = planWith(TWO);
    state.files.plan = planContent;

    const outcome = await settleFirstPlanFit({ taskId: TASK_ID, planContent, language: 'ja' });

    expect(outcome).toMatchObject({ result: 'exempt', rolledBack: false, asked: false });
    expect(state.task.workflowStatus).toBe('plan_created');
    expect(state.files.plan).toBe(planContent);
    expect(state.created).toHaveLength(0);
    expect(metaOf('task_fit_plan_judged')[0]).toMatchObject({
      result: 'exempt',
      reasons: ['conflict_resolution_task'],
    });
  });
});
