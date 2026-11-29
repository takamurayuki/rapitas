/**
 * task-budget-override.test
 *
 * Recording a per-task budget, and resuming a task the budget guard stopped
 * before its verifier (受入条件1・4): the hold is cleared, the task re-enters at
 * in_progress (the verifier's entry status — never draft or plan_approved,
 * which would redo the implementation) and is queued exactly once.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger, logger: noopLogger }));

type TaskRow = { workflowStatus: string; themeId: number | null; haltReason: string | null };
let taskRow: TaskRow | null = null;
let createFails = false;
let releaseFails = false;
const created: Array<Record<string, unknown>> = [];
const updateMany = mock(
  async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    if (releaseFails) throw new Error('db down');
    if (!taskRow || taskRow.haltReason !== args.where.haltReason) return { count: 0 };
    taskRow = { ...taskRow, ...(args.data as Partial<TaskRow>) };
    return { count: 1 };
  },
);
mock.module('../../config/database', () => ({
  prisma: {
    task: { findUnique: async () => (taskRow ? { ...taskRow } : null), updateMany },
    workflowTransition: {
      create: async (args: { data: Record<string, unknown> }) => {
        if (createFails) throw new Error('write failed');
        created.push(args.data);
        return args.data;
      },
      findFirst: async () => null,
    },
  },
}));
let spent = 82.39;
mock.module('./task-budget', () => ({
  resolveTaskBudgetUsd: async () => ({ budgetUsd: 40, source: 'env' as const }),
  getTaskSpendUsd: async () => spent,
  getTaskSpendUsdSince: async () => spent,
  taskBudgetHardMultiple: () => 2,
  resolveTaskBudgetCap: async () => ({ spentUsd: spent, budgetUsd: 40 }),
}));
const recordTransition = mock(async (_p: Record<string, unknown>) => undefined);
mock.module('./transition-recorder', () => ({ recordTransition }));
mock.module('./halt-release', () => ({
  HALT_RELEASED_CAUSE: 'halt_released',
  MIN_HYPOTHESIS_CHARS: 10,
  releaseTaskHalt: async () => ({ ok: false, reason: 'not_halted' }),
  releaseHaltOnHumanAnswer: async () => false,
}));
mock.module('./budget-dispatch-guard', () => ({
  BUDGET_VERIFIER_TIER_HOLD: 'budget_verifier_tier_hold',
  BUDGET_VERIFIER_TIER_HELD_CAUSE: 'budget_verifier_tier_held',
  guardBudgetBeforeDispatch: async () => ({ proceed: true }),
}));
const enqueue = mock(async (_p: Record<string, unknown>) => ({ id: 1 }));
mock.module('./workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => ({ enqueue }) },
}));
const startProcessing = mock(() => {});
mock.module('./workflow-runner', () => ({
  WorkflowRunner: { getInstance: () => ({ startProcessing }) },
}));

const { applyTaskBudgetOverride, TASK_BUDGET_OVERRIDE_CAUSE } =
  await import('./task-budget-override');

const input = {
  budgetUsd: 200,
  reason: '上位モデルで検証し直すため上限を上げる',
  source: 'operator' as const,
  actorLabel: 'オペレーター代理',
};

beforeEach(() => {
  taskRow = { workflowStatus: 'in_progress', themeId: 3, haltReason: 'budget_verifier_tier_hold' };
  createFails = false;
  releaseFails = false;
  spent = 82.39;
  created.length = 0;
  updateMany.mockClear();
  recordTransition.mockClear();
  enqueue.mockClear();
  startProcessing.mockClear();
});

describe('applyTaskBudgetOverride — record', () => {
  test('records the budget, previous budget, reason and source as a ledger row', async () => {
    const result = await applyTaskBudgetOverride(1568, input);
    expect(result).toMatchObject({ ok: true, budgetUsd: 200, previousBudgetUsd: 40 });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      taskId: 1568,
      cause: TASK_BUDGET_OVERRIDE_CAUSE,
      actor: 'user',
      fromStatus: 'in_progress',
      toStatus: 'in_progress',
    });
    expect(JSON.parse(String(created[0]?.metadata))).toEqual({
      budgetUsd: 200,
      previousBudgetUsd: 40,
      reason: input.reason,
      source: 'operator',
      actorLabel: 'オペレーター代理',
    });
  });

  test('a missing task is not_found and nothing is written', async () => {
    taskRow = null;
    expect(await applyTaskBudgetOverride(9, input)).toEqual({ ok: false, reason: 'not_found' });
    expect(created).toHaveLength(0);
  });

  test('a failed ledger write is reported, and no hold is released', async () => {
    createFails = true;
    expect(await applyTaskBudgetOverride(1568, input)).toEqual({
      ok: false,
      reason: 'write_failed',
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  test('stillDowngraded is true when the new budget is still below half the spend', async () => {
    const result = await applyTaskBudgetOverride(1568, { ...input, budgetUsd: 41 });
    expect(result).toMatchObject({ ok: true, stillDowngraded: true });
  });
});

describe('applyTaskBudgetOverride — resume from the verifier', () => {
  test('a held task re-enters at in_progress and is queued once', async () => {
    const result = await applyTaskBudgetOverride(1568, input);
    expect(result).toMatchObject({ ok: true, resumed: true, stillDowngraded: false });

    const data = (updateMany.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      haltReason: null,
      haltedAt: null,
      resumeCondition: null,
      workflowStatus: 'in_progress',
      status: 'in-progress',
    });
    expect(['draft', 'plan_approved']).not.toContain(data.workflowStatus);
    expect(recordTransition.mock.calls[0]?.[0]).toMatchObject({
      cause: 'halt_released',
      toStatus: 'in_progress',
      metadata: { previousHaltReason: 'budget_verifier_tier_hold', budgetOverride: true },
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[0]).toMatchObject({ taskId: 1568, themeId: 3 });
    expect(startProcessing).toHaveBeenCalledTimes(1);
  });

  test('a held task that was written blocked meanwhile also re-enters at in_progress', async () => {
    taskRow = { workflowStatus: 'blocked', themeId: null, haltReason: 'budget_verifier_tier_hold' };
    await applyTaskBudgetOverride(1568, input);
    expect(taskRow?.workflowStatus).toBe('in_progress');
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  test('a task that is not held is only recorded, never queued', async () => {
    taskRow = { workflowStatus: 'plan_approved', themeId: 3, haltReason: null };
    const result = await applyTaskBudgetOverride(1568, input);
    expect(result).toMatchObject({ ok: true, resumed: false });
    expect(updateMany).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('another halt (cost ceiling) is not released by an override', async () => {
    taskRow = { workflowStatus: 'in_progress', themeId: 3, haltReason: 'budget_cost_exceeded' };
    const result = await applyTaskBudgetOverride(1568, input);
    expect(result).toMatchObject({ ok: true, resumed: false });
    expect(taskRow?.haltReason).toBe('budget_cost_exceeded');
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('two overrides in a row queue the task once', async () => {
    await applyTaskBudgetOverride(1568, input);
    const second = await applyTaskBudgetOverride(1568, { ...input, budgetUsd: 300 });
    expect(second).toMatchObject({ ok: true, resumed: false });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(2);
  });

  test('a failed release keeps the override and reports resumed: false', async () => {
    releaseFails = true;
    const result = await applyTaskBudgetOverride(1568, input);
    expect(result).toMatchObject({ ok: true, resumed: false });
    expect(created).toHaveLength(1);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
