/**
 * CLI エピローグの計画後判定テスト（#1615、CLI 経路）
 *
 * 判定サービスと requirement-replan-guard は本物を使い、DB・批評・分割の起票だけを
 * 差し替える。planner フェーズで分けると判定した計画が自動承認されないこと、分けない
 * 場合は記録が残り従来どおり承認されること、HTTP 側で巻き戻した後の収穫が分割前の
 * 計画を書き戻さないことを確かめる。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { AgentOrchestrator } from '../agents/agent-orchestrator';

type Task = Record<string, unknown> & { workflowStatus: string };
type Row = { cause: string; metadata: string; createdAt: Date };
let task: Task;
let transitions: Row[] = [];

type Where = { cause?: string | { in: string[] }; createdAt?: { gte: Date } };
const hit = (t: Row, w: Where) =>
  (typeof w.cause === 'string' ? t.cause === w.cause : !w.cause || w.cause.in.includes(t.cause)) &&
  (!w.createdAt || t.createdAt.getTime() >= w.createdAt.gte.getTime());
const fakeUpdateMany = async (args: { where: Record<string, unknown>; data: Task }) => {
  const ok = Object.entries(args.where).every(([k, v]) => k === 'id' || task[k] === v);
  if (ok) task = { ...task, ...args.data };
  return { count: ok ? 1 : 0 };
};
const rollbackCreate = async (args: { data: { cause: string; metadata: string } }) => {
  transitions.push({ cause: args.data.cause, metadata: args.data.metadata, createdAt: new Date() });
  return {};
};
mock.module('../../config/database', () => ({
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
      findFirst: async (args: { where: Where }) =>
        [...transitions].reverse().find((t) => hit(t, args.where)) ?? null,
    },
    workflowFile: { findFirst: async () => null },
  },
  ensureDatabaseConnection: async () => undefined,
}));
mock.module('../../config/logger', () => {
  const noop = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
  return { createLogger: () => noop, logger: noop, getBackendLogFilePath: () => '' };
});
mock.module('./transition-recorder', () => ({
  recordTransition: async (t: { cause: string; metadata?: Record<string, unknown> }) => {
    transitions.push({
      cause: t.cause,
      metadata: JSON.stringify(t.metadata ?? {}),
      createdAt: new Date(),
    });
  },
}));
const writeWorkflowFile = mock(async (_id: number, _type: string, content: string) => content);
mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: async (_id: number, type: string) =>
    type === 'research' ? RESEARCH : type === 'plan' ? plan : null,
  writeWorkflowFile,
  archiveWorkflowFile: async () => true,
  extractMarkdownFromOutput: (text: string) => text,
  sliceFromReportHeading: (text: string) => text,
  looksLikeAgentLog: () => false,
}));
mock.module('./workflow-invariants', () => ({ checkWorkflowInvariants: async () => [] }));
const maybeAutoApprovePlan = mock(async (..._args: unknown[]) => {
  if (task.workflowStatus !== 'plan_created') return { autoApproved: false };
  task = { ...task, workflowStatus: 'plan_approved' };
  return { autoApproved: true, reason: 'auto' };
});
mock.module('./plan-auto-approve', () => ({ maybeAutoApprovePlan }));
mock.module('../../routes/workflow/handlers/file-save/critic-gate', () => ({
  runPhaseCriticGate: async (p: { newStatus: string }) => ({
    newStatus: p.newStatus,
    criticRejection: null,
  }),
}));
mock.module('./phase-critic/critic-rejection-guard', () => ({
  criticRejectedSince: async () => false,
  checkRejectedResave: async () => ({ isResave: false, reasons: [], severity: null }),
  findRecentCriticBounce: async () => null,
}));
mock.module('./workflow-redispatch', () => ({ scheduleWorkflowRedispatch: () => {} }));
mock.module('./task-fit/auto-split/task-fit-split', () => ({
  runTaskFitSplit: async () => ({ ok: true, followUpTaskIds: [200] }),
  noteSplitFailure: async () => {},
}));

const A = 'rapitas-backend/services/alpha/a.ts';
const B = 'rapitas-frontend/src/b.tsx';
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
  '# 実装計画\n\n## 変更予定ファイル\n\n```json:plan-declaration\n' +
  JSON.stringify({ version: 1, files, commands: [], externalHosts: [] }) +
  '\n```\n';
let plan = planWith([A, B]);

const { runPhaseEpilogue, harvestInvestigationOutput } =
  await import('./workflow-cli-executor-epilogue');
const { settleFirstPlanFit } = await import('./task-fit/task-fit-plan-split');

type ExecuteTaskResult = Awaited<ReturnType<AgentOrchestrator['executeTask']>>;
const transition = {
  role: 'planner' as const,
  outputFile: 'plan' as const,
  nextStatus: 'plan_created' as const,
};
const result = () => ({ success: true, output: '', finalMessage: plan }) as ExecuteTaskResult;
const epilogue = (phaseStartedAt: Date) =>
  runPhaseEpilogue({
    taskId: 1615,
    transition,
    session: { id: 42 },
    result: result(),
    resolvedWorktreePath: null,
    language: 'ja',
    phaseStartedAt,
  });
const judged = () =>
  transitions.filter((t) => t.cause === 'task_fit_plan_judged').map((t) => JSON.parse(t.metadata));

beforeEach(() => {
  task = {
    id: 1615,
    description: '説明',
    status: 'in-progress',
    workflowStatus: 'research_done',
    workflowMode: 'standard',
    theme: { isDevelopment: true },
  };
  transitions = [];
  plan = planWith([A, B]);
  maybeAutoApprovePlan.mockClear();
  writeWorkflowFile.mockClear();
});

describe('planner フェーズの計画後判定（CLI）', () => {
  test('分けると判定したら承認を呼ばず、research_done を返す（受入条件2）', async () => {
    const out = await epilogue(new Date(Date.now() - 1000));
    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
    expect(out.phaseStatus).toBe('research_done');
    expect(task.workflowStatus).toBe('research_done');
    expect(judged()).toHaveLength(1);
    expect(judged()[0]).toMatchObject({ stage: 'plan', result: 'split' });
  });

  test('分けない場合は4指標を記録し、従来どおり承認する（受入条件1・3）', async () => {
    plan = planWith([A]);
    const out = await epilogue(new Date(Date.now() - 1000));
    expect(judged()[0]).toMatchObject({ stage: 'plan', result: 'passed' });
    expect(Object.keys(judged()[0].metrics)).toEqual(
      expect.arrayContaining([
        'fileCount',
        'independentPurposeCount',
        'subsystemCount',
        'protectedPathCount',
      ]),
    );
    expect(maybeAutoApprovePlan).toHaveBeenCalledTimes(1);
    expect(out.phaseStatus).toBe('plan_approved');
  });
});

describe('HTTP で巻き戻した後の収穫（受入条件2）', () => {
  test('分割前の計画を書き戻さず、エピローグは superseded を返す', async () => {
    const phaseStartedAt = new Date(Date.now() - 1000);
    // The agent PUT the plan mid-phase and the HTTP path withdrew it.
    task = { ...task, workflowStatus: 'plan_created' };
    expect(
      await settleFirstPlanFit({ taskId: 1615, planContent: plan, language: 'ja' }),
    ).toMatchObject({ rolledBack: true });

    await harvestInvestigationOutput({
      taskId: 1615,
      transition,
      result: result(),
      isInvestigationPhase: true,
      phaseStartedAt,
    });
    expect(writeWorkflowFile).not.toHaveBeenCalled();

    const out = await epilogue(phaseStartedAt);
    expect(out).toMatchObject({ superseded: true, phaseStatus: 'research_done' });
    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
    expect(task.workflowStatus).toBe('research_done');
  });
});

describe('計画後のモックの歯止め（#2056）', () => {
  test('reports awaiting_question when the plan stops for mocks', async () => {
    plan = planWith([A]);
    maybeAutoApprovePlan.mockImplementationOnce(async () => {
      task = { ...task, workflowStatus: 'awaiting_question' };
      return { autoApproved: false, newStatus: 'awaiting_question' };
    });
    const out = await epilogue(new Date(Date.now() - 1000));
    expect(out.phaseStatus).toBe('awaiting_question');
  });
});
