/**
 * task-fit-plan-split テスト（#1615）: 7通りの結果の記録と4指標、1回だけの判定、
 * 巻き戻しのトランザクションと処理順、再保存の照合、planner への通知を確かめる。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Row = { cause: string; metadata: string; createdAt: number };
const calls: string[] = [];
let transitions: Row[] = [];
let task: {
  description: string;
  workflowStatus: string;
  theme: { isDevelopment: boolean } | null;
} = { description: '説明', workflowStatus: 'plan_created', theme: { isDevelopment: true } };
let rolledCount = 1;
let research: string | null = null;

const recordTransition = mock(async (t: { cause: string; metadata?: Record<string, unknown> }) => {
  calls.push(`record:${t.cause}`);
  transitions.push({
    cause: t.cause,
    metadata: JSON.stringify(t.metadata ?? {}),
    createdAt: transitions.length,
  });
});

let createFails = false;
let archiveFails = false;
const prismaTask = { findUnique: async () => task };
// The rollback's state change and record are staged and applied only when the
// transaction body returns, so a failed create leaves both unchanged (Q1).
const $transaction = async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
  let staged: typeof task | null = null;
  const created: Row[] = [];
  const tx = {
    task: {
      updateMany: async (args: { where: { workflowStatus: string } }) => {
        calls.push(`updateMany:${args.where.workflowStatus}`);
        if (rolledCount === 1) staged = { ...task, workflowStatus: 'research_done' };
        return { count: rolledCount };
      },
    },
    workflowTransition: {
      create: async (args: { data: { cause: string; metadata: string } }) => {
        if (createFails) throw new Error('write failed');
        calls.push(`record:${args.data.cause}`);
        created.push({ cause: args.data.cause, metadata: args.data.metadata, createdAt: 0 });
        return {};
      },
    },
  };
  const out = await fn(tx);
  if (staged) task = staged;
  transitions.push(...created.map((r) => ({ ...r, createdAt: transitions.length })));
  return out;
};
mock.module('../../../config', () => ({
  prisma: {
    task: prismaTask,
    $transaction,
    workflowTransition: {
      findFirst: async (args: { where: { cause: string } }) =>
        [...transitions].reverse().find((t) => t.cause === args.where.cause) ?? null,
    },
  },
}));
mock.module('../../../config/logger', () => {
  const noop = { info() {}, warn() {}, error() {}, debug() {} };
  return { createLogger: () => noop };
});
mock.module('../transition-recorder', () => ({ recordTransition }));
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async () => research,
  archiveWorkflowFile: async (_id: number, type: string) => {
    if (archiveFails) throw new Error('archive failed');
    calls.push(`archive:${type}`);
    return true;
  },
}));
const redispatch = mock((_id: number, reason: string) => calls.push(`redispatch:${reason}`));
mock.module('../workflow-redispatch', () => ({ scheduleWorkflowRedispatch: redispatch }));
let splitOk = true;
const runTaskFitSplit = mock(async (_id: number, _parts: unknown[], opts: { stage?: string }) => {
  calls.push(`split:${opts.stage}`);
  return splitOk
    ? { ok: true, followUpTaskIds: [200] }
    : { ok: false, error: 'boom', followUpTaskIds: [] };
});
const noteSplitFailure = mock(async () => {
  calls.push('note');
});
mock.module('./auto-split/task-fit-split', () => ({ runTaskFitSplit, noteSplitFailure }));

const { settleFirstPlanFit, isSupersededPlanResave, TASK_FIT_PLAN_CAUSES } =
  await import('./task-fit-plan-split');
const { buildTaskFitSplitContext } = await import('./auto-split/task-fit-split-context');

const A = 'rapitas-backend/services/alpha/a.ts';
const B = 'rapitas-frontend/src/b.tsx';
const purposes = [
  { id: 'p1', title: '目的1', scope: '範囲1', files: [A], acceptanceCriteria: ['条件1'] },
  { id: 'p2', title: '目的2', scope: '範囲2', files: [B], acceptanceCriteria: ['条件2'] },
];
const researchWith = (fit: Record<string, unknown>) =>
  '# 調査\n\n```json task-fit\n' + JSON.stringify(fit) + '\n```\n';
const planWith = (files: string[]) =>
  '# 計画\n\n```json:plan-declaration\n' +
  JSON.stringify({ version: 1, files, commands: [], externalHosts: [] }) +
  '\n```\n';
const twoPurposes = researchWith({ plannedFiles: [A, B], kinds: [], purposes });

const judged = () => transitions.filter((t) => t.cause === TASK_FIT_PLAN_CAUSES.judged);
const lastJudged = () => JSON.parse(judged().at(-1)?.metadata ?? '{}');
const run = (plan: string) =>
  settleFirstPlanFit({ taskId: 1615, planContent: plan, language: 'ja' });

beforeEach(() => {
  calls.length = 0;
  transitions = [];
  task = { description: '説明', workflowStatus: 'plan_created', theme: { isDevelopment: true } };
  rolledCount = 1;
  research = twoPurposes;
  splitOk = true;
  createFails = false;
  archiveFails = false;
  recordTransition.mockClear();
  runTaskFitSplit.mockClear();
  redispatch.mockClear();
});

describe('4指標と結果の記録（受入条件1）', () => {
  const KEYS = ['fileCount', 'independentPurposeCount', 'subsystemCount', 'protectedPathCount'];
  const expectMetrics = (result: string) => {
    expect(lastJudged()).toMatchObject({ stage: 'plan', result });
    expect(Object.keys(lastJudged().metrics)).toEqual(expect.arrayContaining(KEYS));
  };

  test('split: 2目的の計画を分け、巻き戻して記録する', async () => {
    const out = await run(planWith([A, B]));
    expect(out).toMatchObject({ result: 'split', rolledBack: true });
    expectMetrics('split');
    expect(lastJudged().metrics.independentPurposeCount).toBe(2);
    expect(lastJudged().followUpTaskIds).toEqual([200]);
  });

  test('split_failed: 分割に失敗しても research_done のまま planner をやり直す', async () => {
    splitOk = false;
    const out = await run(planWith([A, B]));
    expect(out).toMatchObject({ result: 'split_failed', rolledBack: true });
    expect(task.workflowStatus).toBe('research_done');
    expect(calls).toContain('note');
    expect(calls.at(-1)).toBe('redispatch:task_fit_plan_split');
    expectMetrics('split_failed');
  });

  test('kept: 分割で作ったタスクは分けない', async () => {
    task = { ...task, description: '分割元: #1614 / 2\n説明' };
    expect(await run(planWith([A, B]))).toMatchObject({ result: 'kept', rolledBack: false });
    expectMetrics('kept');
    expect(task.workflowStatus).toBe('plan_created');
  });

  test('passed: 計画の宣言ファイルで絞ると目的が1つになる', async () => {
    expect(await run(planWith([A]))).toMatchObject({ result: 'passed', rolledBack: false });
    expectMetrics('passed');
    expect(lastJudged().metrics.fileCount).toBe(1);
    expect(runTaskFitSplit).not.toHaveBeenCalled();
  });

  test('declined: 人が分けずに進めると選んでいたら、指標だけ記録する', async () => {
    transitions.push({ cause: 'task_fit_split_declined', metadata: '{}', createdAt: -1 });
    expect(await run(planWith([A, B]))).toMatchObject({ result: 'declined', rolledBack: false });
    expectMetrics('declined');
    expect(runTaskFitSplit).not.toHaveBeenCalled();
  });

  test('unjudged: research.md の申告が読めなければ、計画のファイルだけで測る', async () => {
    research = null;
    expect(await run(planWith([A, B]))).toMatchObject({ result: 'unjudged' });
    expectMetrics('unjudged');
    expect(lastJudged().metrics.fileCount).toBe(2);
  });

  test('unjudged: 宣言ファイルが0件なら no_plan_files', async () => {
    expect(await run('# 計画\n\n本文だけ')).toMatchObject({ result: 'unjudged' });
    expect(lastJudged().reasons).toEqual(['no_plan_files']);
    expect(lastJudged().metrics.fileCount).toBe(0);
  });

  test('status_moved: 条件付き更新が0件なら退避も分割もしない', async () => {
    rolledCount = 0;
    expect(await run(planWith([A, B]))).toMatchObject({
      result: 'status_moved',
      rolledBack: false,
    });
    expectMetrics('status_moved');
    expect(calls.some((c) => c.startsWith('archive'))).toBe(false);
    expect(runTaskFitSplit).not.toHaveBeenCalled();
  });
});

describe('1回だけの判定と処理順（受入条件2、d2・d3）', () => {
  test('分けるときの順序', async () => {
    await run(planWith([A, B]));
    expect(calls).toEqual([
      'updateMany:plan_created',
      `record:${TASK_FIT_PLAN_CAUSES.rollback}`,
      'archive:plan',
      'split:plan',
      `record:${TASK_FIT_PLAN_CAUSES.judged}`,
      'redispatch:task_fit_plan_split',
    ]);
  });

  test('巻き戻しの記録が保存できなければ状態も戻らず、退避も分割もしない（Q1）', async () => {
    createFails = true;
    expect(await run(planWith([A, B]))).toMatchObject({ result: null, rolledBack: false });
    expect(task.workflowStatus).toBe('plan_created');
    expect(transitions.filter((t) => t.cause === TASK_FIT_PLAN_CAUSES.rollback)).toHaveLength(0);
    expect(calls.some((c) => c.startsWith('archive'))).toBe(false);
    expect(runTaskFitSplit).not.toHaveBeenCalled();
    // Nothing was judged, so the next save of a plan is checked again.
    expect(judged()).toHaveLength(0);
    createFails = false;
    expect(await run(planWith([A, B]))).toMatchObject({ result: 'split', rolledBack: true });
  });

  test('確定後に退避が失敗しても承認を止める（rolledBack: true）', async () => {
    archiveFails = true;
    expect(await run(planWith([A, B]))).toMatchObject({ rolledBack: true });
    expect(task.workflowStatus).toBe('research_done');
    expect(await isSupersededPlanResave(1615, planWith([A, B]))).toBe(true);
  });

  test('判定記録があれば2回目は判定も記録もしない', async () => {
    await run(planWith([A]));
    task = { ...task, workflowStatus: 'plan_created' };
    expect(await run(planWith([A, B]))).toMatchObject({ result: null, rolledBack: false });
    expect(judged()).toHaveLength(1);
  });

  test('plan_created でない、または開発テーマでなければ何もしない', async () => {
    task = { ...task, workflowStatus: 'research_done' };
    expect(await run(planWith([A, B]))).toMatchObject({ result: null, rolledBack: false });
    task = { ...task, workflowStatus: 'plan_created', theme: { isDevelopment: false } };
    expect(await run(planWith([A, B]))).toMatchObject({ result: null });
    expect(transitions).toHaveLength(0);
  });

  test('同時に2回呼ばれても、分割は1回だけ', async () => {
    const [first, second] = await Promise.all([run(planWith([A, B])), run(planWith([A, B]))]);
    expect(first.rolledBack).toBe(true);
    expect(second).toMatchObject({ result: null, rolledBack: false });
    expect(runTaskFitSplit).toHaveBeenCalledTimes(1);
  });

  test('d4: 宣言フェンスが無ければ本文の変更予定ファイルを数える', async () => {
    const body = `# 計画\n\n## 変更予定ファイル\n\n| ファイル | 内容 |\n| --- | --- |\n| \`${A}\` | x |\n| \`${B}\` | y |\n`;
    expect(await run(body)).toMatchObject({ result: 'split' });
    expect(lastJudged().metrics.fileCount).toBe(2);
  });
});

describe('退避した計画の再保存（受入条件2）', () => {
  test('巻き戻した計画と同一本文なら true、違えば false、記録が無ければ false', async () => {
    const plan = planWith([A, B]);
    expect(await isSupersededPlanResave(1615, plan)).toBe(false);
    await run(plan);
    expect(await isSupersededPlanResave(1615, `\n${plan}\n`)).toBe(true);
    expect(await isSupersededPlanResave(1615, planWith([A]))).toBe(false);
  });
});

describe('planner への範囲の通知（チェックリスト5）', () => {
  const db = (stage?: string) => ({
    workflowTransition: {
      findFirst: async () => ({
        cause: 'task_fit_split_applied',
        metadata: JSON.stringify({
          stage,
          kept: { title: '目的1', scope: '範囲1', files: [A] },
          moved: [{ taskId: 200, title: '目的2', files: [B] }],
        }),
      }),
    },
  });

  test('段階 plan なら計画後の見出しと退避済みの1行が出て、調査段階の文言は変わらない', async () => {
    const ja = await buildTaskFitSplitContext(db('plan'), 1615, 'ja');
    expect(ja).toContain('## このタスクの範囲（計画後の自動分割）');
    expect(ja).toContain('分割前の計画は退避済み');
    expect(await buildTaskFitSplitContext(db('plan'), 1615, 'en')).toContain(
      'after the first plan',
    );
    const research = await buildTaskFitSplitContext(db('research'), 1615, 'ja');
    expect(research).toContain('## このタスクの範囲（調査後の自動分割）');
    expect(research).not.toContain('退避済み');
  });
});
