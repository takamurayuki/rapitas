/**
 * plan-post-processing の計画後判定テスト（#1615、HTTP 経路）
 *
 * 判定サービスは本物を使い、DB と分割の起票だけを差し替える。分けると判定した計画が
 * 自動承認されないこと、判定中のランナー承認（settlePlanCreated）が通らないこと、
 * 退避した計画の同一本文の再保存が 422 になること、分けない場合は従来どおり承認
 * されること、スキーマ変更を宣言した計画も判定されることを確かめる。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Task = Record<string, unknown> & { workflowStatus: string; updatedAt: Date };
type Row = { cause: string; metadata: string };
let task: Task;
let transitions: Row[] = [];
const runnerApprovals: unknown[] = [];

const matches = (where: Record<string, unknown>) =>
  Object.entries(where).every(([k, v]) =>
    k === 'id' ? true : v instanceof Date ? task.updatedAt === v : task[k] === v,
  );
const fakeUpdateMany = async (args: { where: Record<string, unknown>; data: Task }) => {
  if (args.data.workflowStatus === 'plan_approved') runnerApprovals.push(args);
  if (!matches(args.where)) return { count: 0 };
  task = { ...task, ...args.data };
  return { count: 1 };
};
let createFails = false;
const rollbackCreate = async (args: { data: { cause: string; metadata: string } }) => {
  if (createFails) throw new Error('write failed');
  transitions.push({ cause: args.data.cause, metadata: args.data.metadata });
  return {};
};
mock.module('../../../../config/database', () => ({
  prisma: {
    // The rollback runs in a transaction; the same fakes stand in for tx.
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ task: { updateMany: fakeUpdateMany }, workflowTransition: { create: rollbackCreate } }),
    task: {
      findUnique: async () => task,
      update: async (args: { data: Record<string, unknown> }) => {
        task = { ...task, ...args.data };
        return task;
      },
      updateMany: (args: { where: Record<string, unknown>; data: Task }) => fakeUpdateMany(args),
    },
    workflowTransition: {
      findFirst: async (args: { where: { cause: string } }) =>
        [...transitions].reverse().find((t) => t.cause === args.where.cause) ?? null,
    },
    workflowFile: { findFirst: async () => null },
  },
  ensureDatabaseConnection: async () => undefined,
}));
mock.module('../../../../config/logger', () => {
  const noop = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
  return { createLogger: () => noop, logger: noop, getBackendLogFilePath: () => '/tmp/b.log' };
});
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: async (t: { cause: string; metadata?: Record<string, unknown> }) => {
    transitions.push({ cause: t.cause, metadata: JSON.stringify(t.metadata ?? {}) });
  },
}));
const maybeAutoApprovePlan = mock(async (..._args: unknown[]) => {
  if (task.workflowStatus !== 'plan_created') return { autoApproved: false };
  task = { ...task, workflowStatus: 'plan_approved' };
  return { autoApproved: true };
});
mock.module('../../../../services/workflow/plan-auto-approve', () => ({ maybeAutoApprovePlan }));
mock.module('../../../../services/workflow/subtask-split-policy', () => ({
  isSubtaskSplitEnabled: () => false,
}));
let researchGate: Promise<void> = Promise.resolve();
const writeWorkflowFile = mock(async (_id: number, _type: string, content: string) => content);
mock.module('../../../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: async (_id: number, type: string) => {
    await researchGate;
    return type === 'research' ? RESEARCH : null;
  },
  archiveWorkflowFile: async () => true,
  writeWorkflowFile,
  sliceFromReportHeading: (text: string) => text,
  extractMarkdownFromOutput: () => null,
  looksLikeAgentLog: () => false,
}));
mock.module('../../../../services/workflow/workflow-redispatch', () => ({
  scheduleWorkflowRedispatch: () => {},
}));
const runTaskFitSplit = mock(async (..._args: unknown[]) => ({ ok: true, followUpTaskIds: [200] }));
mock.module('../../../../services/workflow/task-fit/auto-split/task-fit-split', () => ({
  runTaskFitSplit,
  noteSplitFailure: async () => {},
}));
mock.module('../../../../services/workflow/phase-critic/critic-rejection-guard', () => ({
  checkRejectedResave: async () => ({ isResave: false, reasons: [], severity: null }),
  criticRejectedSince: async () => false,
  findRecentCriticBounce: async () => null,
}));
mock.module('../../../../services/system/prompt-language-store', () => ({
  readPromptLanguage: () => 'ja',
  asPromptLanguage: () => 'ja',
  writePromptLanguage: () => {},
}));
mock.module('../../../../services/workflow/workflow-runner-item-helpers', () => ({
  shouldAutoApprovePlan: async () => true,
}));
mock.module('../../../../services/agents/task-execution-lock', () => ({
  isTaskExecutionLocked: () => false,
  getTaskExecutionCancellationVersion: () => 0,
}));

const A = 'rapitas-backend/services/alpha/a.ts';
const B = 'rapitas-frontend/src/b.tsx';
const SCHEMA = 'rapitas-backend/prisma/schema/task.prisma';
const RESEARCH =
  '# 調査\n\n```json task-fit\n' +
  JSON.stringify({
    plannedFiles: [A, B],
    purposes: [
      { id: 'p1', title: '目的1', scope: '範囲1', files: [A], acceptanceCriteria: ['条件1'] },
      { id: 'p2', title: '目的2', scope: '範囲2', files: [B], acceptanceCriteria: ['条件2'] },
    ],
  }) +
  '\n```\n';
const planWith = (files: string[]) =>
  '# 実装計画\n\n```json:plan-declaration\n' +
  JSON.stringify({ version: 1, files, commands: [], externalHosts: [] }) +
  '\n```\n';

const { runPlanPostProcessing } = await import('./plan-post-processing');
const { prepareAndPersistContent } = await import('./content-prep');
const { settlePlanCreated } =
  await import('../../../../services/workflow/workflow-runner-plan-approval');

const post = (content: string) =>
  runPlanPostProcessing({
    taskId: 1615,
    fileType: 'plan',
    newStatus: 'plan_created',
    content,
    fileLanguage: 'ja',
  });
const judged = () => transitions.filter((t) => t.cause === 'task_fit_plan_judged');

beforeEach(() => {
  task = {
    id: 1615,
    description: '説明',
    workflowStatus: 'plan_created',
    theme: { isDevelopment: true },
    forbiddenChangeOverride: false,
    updatedAt: new Date(1),
  };
  transitions = [];
  runnerApprovals.length = 0;
  researchGate = Promise.resolve();
  maybeAutoApprovePlan.mockClear();
  writeWorkflowFile.mockClear();
  runTaskFitSplit.mockClear();
  createFails = false;
});

describe('分けると判定した計画（受入条件2、HTTP）', () => {
  test('自動承認が有効でも承認されず、research_done を返す', async () => {
    const out = await post(planWith([A, B]));
    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
    expect(out).toEqual({ newStatus: 'research_done', autoApproved: false, splitResult: null });
    expect(task.workflowStatus).toBe('research_done');
    expect(JSON.parse(judged()[0].metadata)).toMatchObject({ stage: 'plan', result: 'split' });
  });

  test('判定中にランナーが来ても plan_approved にしない', async () => {
    let open!: () => void;
    researchGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const saving = post(planWith([A, B]));
    const queue = { updateStatus: mock(async () => undefined) };
    const runner = settlePlanCreated(queue, { id: 9, taskId: 1615 }, () => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(runnerApprovals).toHaveLength(0);
    open();
    expect(await saving).toMatchObject({ newStatus: 'research_done' });
    expect(await runner).toBe('continue');
    expect(runnerApprovals).toHaveLength(0);
    expect(task.workflowStatus).toBe('research_done');
  });

  test('退避した計画と同一本文の再保存は 422 で、書き込まない', async () => {
    const plan = planWith([A, B]);
    await post(plan);
    const params = {
      taskId: 1615,
      fileType: 'plan' as const,
      currentStatusForGuard: 'research_done' as const,
    };
    const again = await prepareAndPersistContent({ ...params, body: plan });
    expect(again).toMatchObject({ ok: false, status: 422 });
    expect(writeWorkflowFile).not.toHaveBeenCalled();
    expect(transitions.at(-1)?.cause).toBe('superseded_plan_resave_blocked');
    const revised = await prepareAndPersistContent({ ...params, body: planWith([A]) });
    expect(revised.ok).toBe(true);
    expect(writeWorkflowFile).toHaveBeenCalledTimes(1);
  });
});

describe('巻き戻しの記録の保存失敗（受入条件2、Q1）', () => {
  test('状態は plan_created のまま分割せず、同一本文の再保存は次の判定で分ける', async () => {
    const plan = planWith([A, B]);
    createFails = true;
    await post(plan);
    expect(runTaskFitSplit).not.toHaveBeenCalled();
    expect(transitions.map((t) => t.cause)).not.toContain('task_fit_plan_split_rollback');
    expect(judged()).toHaveLength(0);
    // No split happened, so the unchanged plan may take the usual approval path.
    expect(maybeAutoApprovePlan).toHaveBeenCalledTimes(1);

    createFails = false;
    task = { ...task, workflowStatus: 'plan_created' };
    maybeAutoApprovePlan.mockClear();
    expect(await post(plan)).toMatchObject({ newStatus: 'research_done', autoApproved: false });
    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
    expect(runTaskFitSplit).toHaveBeenCalledTimes(1);
  });
});

describe('分けない場合（受入条件1・3、HTTP）', () => {
  test('passed を記録し、従来の引数で1回承認する', async () => {
    const out = await post(planWith([A]));
    expect(JSON.parse(judged()[0].metadata)).toMatchObject({ stage: 'plan', result: 'passed' });
    expect(JSON.parse(judged()[0].metadata).metrics).toMatchObject({ fileCount: 1 });
    expect(maybeAutoApprovePlan).toHaveBeenCalledTimes(1);
    expect(maybeAutoApprovePlan.mock.calls[0]).toEqual([
      1615,
      'ja',
      { autoAdvance: true, onHeldApproval: undefined },
    ]);
    expect(out).toEqual({ newStatus: 'plan_approved', autoApproved: true, splitResult: null });
  });

  test('スキーマ変更を宣言した計画も判定され、記録が残る', async () => {
    const out = await post(planWith([A, SCHEMA]));
    expect(judged()).toHaveLength(1);
    expect(JSON.parse(judged()[0].metadata).metrics).toHaveProperty('protectedPathCount');
    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
    expect(transitions.map((t) => t.cause)).toContain('auto_approve_blocked_forbidden_change');
    expect(out.newStatus).toBe('plan_created');
  });
});
