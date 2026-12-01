/**
 * plan-file-split.test（#1632）: 目的の申告が読めない計画を、ファイル数とまとまりで
 * 判定する。計画段階・調査段階・HTTP と CLI の入口を確かめる。変更前にも存在する
 * モジュールだけを import するため、基準コミットでも実行できる。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { AgentOrchestrator } from '../../../../agents/agent-orchestrator';
import {
  addTransition,
  CRITERIA,
  filesIn,
  metaOf,
  planWith,
  researchWith,
  resetState,
  setIncludePlan,
  state,
  TASK_ID,
} from './file-split-fixture';

const maybeAutoApprovePlan = mock(async (..._args: unknown[]) => ({ autoApproved: false }));
mock.module('../../../plan-auto-approve', () => ({ maybeAutoApprovePlan }));
mock.module('../../../subtask-split-policy', () => ({ isSubtaskSplitEnabled: () => false }));
mock.module('../../../../../routes/workflow/handlers/file-save/critic-gate', () => ({
  runPhaseCriticGate: async (p: { newStatus: string }) => ({
    newStatus: p.newStatus,
    criticRejection: null,
  }),
}));
mock.module('../../../workflow-invariants', () => ({ checkWorkflowInvariants: async () => [] }));

const { settleFirstPlanFit } = await import('../../task-fit-plan-split');
const { invalidateModeConfigCache } = await import('../../../workflow-mode-config');
const { settleCriteriaFromResearch } = await import('../../../research-criteria-review');
const { runPlanPostProcessing } =
  await import('../../../../../routes/workflow/handlers/file-save/plan-post-processing');
const { runPhaseEpilogue } = await import('../../../workflow-cli-executor-epilogue');

const TWO = [...filesIn('alpha', 13), ...filesIn('beta', 13)];
const run = (files: string[]) =>
  settleFirstPlanFit({ taskId: TASK_ID, planContent: planWith(files), language: 'ja' });
const judged = () => metaOf('task_fit_plan_judged');
const questions = () => metaOf('task_fit_file_split_question');
/** A readable report whose purposes name none of the plan's files. */
const UNRELATED = researchWith({
  plannedFiles: ['x/y.ts'],
  purposes: [
    { id: 'p1', title: 't', scope: 's', files: ['x/y.ts'], acceptanceCriteria: ['条件A'] },
  ],
});

beforeEach(() => {
  resetState();
  invalidateModeConfigCache();
  maybeAutoApprovePlan.mockClear();
});

describe('目的の申告が読めない計画（受入条件1・2）', () => {
  test.each([
    ['no_readable_block', null],
    ['no_purposes', UNRELATED],
  ])('%s の26ファイルは素通りせず分ける', async (why, research) => {
    state.files.research = research;
    expect(await run(TWO)).toMatchObject({ result: 'split', rolledBack: true });
    expect(state.task.workflowStatus).toBe('research_done');
    expect(state.created).toHaveLength(1);
    expect(judged()[0]).toMatchObject({
      result: 'split',
      basis: 'file_count_and_subsystems',
      purposeUnreadable: why,
      progress: 'none',
    });
    expect(judged()[0].reasons).toEqual([why, 'over_hard_limit']);
  });

  test('元の完了条件は全件1部目に残り、後続は担当ファイルの条件を持つ', async () => {
    await run(TWO);
    expect(state.criteriaWrites[0]).toEqual(expect.arrayContaining(CRITERIA));
    const child = state.created[0] as { title: string; acceptanceCriteria: string[] };
    expect(child.title).toBe('大きいタスク（2部目: rapitas-backend/services/beta）');
    expect(child.acceptanceCriteria[0]).toContain('rapitas-backend/services/beta/f0.ts');
    expect(child.acceptanceCriteria[0]).toContain(`#${TASK_ID}`);
  });

  test('境界: 25ファイル・2まとまりは分けず、26なら分ける', async () => {
    const files = [...filesIn('alpha', 13), ...filesIn('beta', 12)];
    expect(await run(files)).toMatchObject({ result: 'unjudged', rolledBack: false });
    resetState();
    expect(await run(TWO)).toMatchObject({ result: 'split' });
  });

  test('サブシステムが3なら25ファイル以下でも分ける', async () => {
    const files = [...filesIn('a', 1), ...filesIn('b', 1), ...filesIn('c', 1)];
    expect(await run(files)).toMatchObject({ result: 'split' });
    expect(judged()[0].reasons).toEqual(['no_readable_block', 'subsystem_limit']);
  });

  test('まとまりが1つの26ファイルは分けられないので人に聞く', async () => {
    expect(await run(filesIn('alpha', 26))).toMatchObject({ result: 'asked', rolledBack: false });
    expect(state.task.workflowStatus).toBe('awaiting_question');
    expect(questions()[0]).toMatchObject({ previousStatus: 'plan_created' });
    expect(state.files.question).toContain('"revise"');
    expect(state.created).toHaveLength(0);
  });
});

describe('分けない場合と聞く場合（受入条件4）', () => {
  test.each([
    ['コミットか未コミットの変更がある', () => (state.diff = [{ filename: 'a.ts' }])],
    ['作業用の場所が削除済み', () => (state.usable = false)],
    ['git が失敗する', () => (state.diffFails = true)],
  ])('%sタスクは自動で分けず聞く', async (_name, arrange) => {
    state.worktree = '/wt';
    arrange();
    expect(await run(TWO)).toMatchObject({ result: 'asked', rolledBack: false });
    expect(state.created).toHaveLength(0);
    expect(state.calls).not.toContain('archive:plan');
    expect(state.files.question).toContain('"split"');
  });

  test('質問の上限に達していれば聞かず記録だけ残す', async () => {
    state.worktree = '/wt';
    state.diff = [{ filename: 'a.ts' }];
    for (let i = 0; i < 3; i++) {
      addTransition({ cause: 'file_saved:question', fromStatus: 'plan_approved' });
    }
    expect(await run(TWO)).toMatchObject({ result: 'question_budget', rolledBack: false });
    expect(state.task.workflowStatus).toBe('plan_created');
    expect(questions()).toHaveLength(0);
    expect(judged()[0]).toMatchObject({ result: 'question_budget', progress: 'present' });
  });

  test('分割で作ったタスクは kept、分けないと選んだタスクは declined', async () => {
    state.task.description = '分割元: #1 / 2';
    expect(await run(TWO)).toMatchObject({ result: 'kept' });
    resetState();
    addTransition({ cause: 'task_fit_split_declined' });
    expect(await run(TWO)).toMatchObject({ result: 'declined' });
    expect(questions()).toHaveLength(0);
  });

  test('停止状態への更新が0件なら質問にせず status_moved', async () => {
    state.casCount = 0;
    expect(await run(filesIn('alpha', 26))).toMatchObject({ result: 'status_moved' });
    expect(state.task.workflowStatus).toBe('plan_created');
    expect(questions()).toHaveLength(0);
  });

  test('2回目の保存では判定も質問もしない', async () => {
    await run(filesIn('alpha', 26));
    state.task.workflowStatus = 'plan_created';
    expect(await run(filesIn('alpha', 26))).toMatchObject({ result: null });
    expect(questions()).toHaveLength(1);
  });
});

describe('調査段階（受入条件5）', () => {
  const research = researchWith({ plannedFiles: TWO });
  beforeEach(() => {
    state.task.workflowStatus = 'research_done';
    state.task.agentGenerated = true;
  });

  test('軽量モードは目的の申告が無くても件数で分け、2回目は何もしない', async () => {
    state.task.workflowMode = 'lightweight';
    setIncludePlan('lightweight', false);
    expect(await settleCriteriaFromResearch(TASK_ID, research)).toBe(false);
    expect(state.created).toHaveLength(1);
    expect(metaOf('task_fit_file_judged')[0]).toMatchObject({ result: 'split' });
    await settleCriteriaFromResearch(TASK_ID, research);
    expect(metaOf('task_fit_file_judged')).toHaveLength(1);
  });

  test('軽量モードの利用者タスクで実装があれば research_done で聞く', async () => {
    state.task.workflowMode = 'lightweight';
    setIncludePlan('lightweight', false);
    state.task.agentGenerated = false;
    state.worktree = '/wt';
    state.diff = [{ filename: 'a.ts' }];
    expect(
      await settleCriteriaFromResearch(TASK_ID, researchWith({ plannedFiles: TWO, kinds: [] })),
    ).toBe(true);
    expect(state.created).toHaveLength(0);
  });

  test('計画を含む設定（標準・includePlan=true）は計画段階に持ち越し、何も分けない', async () => {
    setIncludePlan('standard', true);
    expect(await settleCriteriaFromResearch(TASK_ID, research)).toBe(false);
    expect(state.created).toHaveLength(0);
    expect(metaOf('task_fit_file_judged')).toHaveLength(0);
  });
});

describe('質問にした計画は承認されない（HTTP と CLI）', () => {
  test('HTTP の保存は awaiting_question を返し、承認を呼ばない', async () => {
    const out = await runPlanPostProcessing({
      taskId: TASK_ID,
      fileType: 'plan',
      newStatus: 'plan_created',
      content: planWith(filesIn('alpha', 26)),
      fileLanguage: 'ja',
    });
    expect(out).toEqual({ newStatus: 'awaiting_question', autoApproved: false, splitResult: null });
    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
    expect(state.task.workflowStatus).toBe('awaiting_question');
  });

  test('CLI のエピローグは awaiting_question を返し、承認を呼ばない', async () => {
    state.task.workflowStatus = 'research_done';
    const plan = planWith(filesIn('alpha', 26));
    state.files.plan = plan;
    type Result = Awaited<ReturnType<AgentOrchestrator['executeTask']>>;
    const out = await runPhaseEpilogue({
      taskId: TASK_ID,
      transition: { role: 'planner', outputFile: 'plan', nextStatus: 'plan_created' },
      session: { id: 1 },
      result: { success: true, output: '', finalMessage: plan } as Result,
      resolvedWorktreePath: null,
      language: 'ja',
      phaseStartedAt: new Date(Date.now() - 1000),
    });
    expect(out.phaseStatus).toBe('awaiting_question');
    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
    expect(state.task.workflowStatus).toBe('awaiting_question');
  });
});
