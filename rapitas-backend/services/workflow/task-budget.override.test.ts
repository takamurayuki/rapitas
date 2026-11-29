/**
 * task-budget.override.test
 *
 * A per-task budget override recorded by a person replaces the env budget in
 * the routing cap (受入条件1・7). Task 1568 spent $82.39 against the shared
 * $40 budget and was capped at economy; raising its own budget to $100 must
 * lift the cap without touching the env var or restarting.
 */
import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const agentFindMany = mock(() => Promise.resolve([] as Array<Record<string, unknown>>));
const transitionFindFirst = mock(
  (): Promise<{ metadata: unknown } | null> => Promise.resolve(null),
);

mock.module('../../config/database', () => ({
  prisma: {
    agentExecution: { findMany: agentFindMany },
    workflowTransition: { findFirst: transitionFindFirst },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

const { resolveTaskBudgetCap, resolveTaskBudgetUsd, taskBudgetHardMultiple } =
  await import('./task-budget');
const { readTaskBudgetOverride, TASK_BUDGET_OVERRIDE_CAUSE } =
  await import('./task-budget-override');

const spend = (usd: number) => [{ costUsd: usd, claudeSessionId: null, startedAt: null }];
const override = (budgetUsd: unknown) => ({
  metadata: JSON.stringify({ budgetUsd, reason: '検証を上位モデルでやり直すため', source: 'ui' }),
});

const savedBudget = process.env.RAPITAS_TASK_BUDGET_USD;
const savedMultiple = process.env.RAPITAS_TASK_BUDGET_HARD_MULTIPLE;

beforeEach(() => {
  process.env.RAPITAS_TASK_BUDGET_USD = '40';
  delete process.env.RAPITAS_TASK_BUDGET_HARD_MULTIPLE;
  agentFindMany.mockReset().mockResolvedValue([]);
  transitionFindFirst.mockReset().mockResolvedValue(null);
});
afterEach(() => {
  if (savedBudget === undefined) delete process.env.RAPITAS_TASK_BUDGET_USD;
  else process.env.RAPITAS_TASK_BUDGET_USD = savedBudget;
  if (savedMultiple === undefined) delete process.env.RAPITAS_TASK_BUDGET_HARD_MULTIPLE;
  else process.env.RAPITAS_TASK_BUDGET_HARD_MULTIPLE = savedMultiple;
});

describe('readTaskBudgetOverride', () => {
  test('returns null when the task has no override row', async () => {
    expect(await readTaskBudgetOverride(1568)).toBeNull();
  });

  test('reads the newest override row by cause, newest first', async () => {
    transitionFindFirst.mockResolvedValue(override(100));
    expect(await readTaskBudgetOverride(1568)).toBe(100);
    const args = (transitionFindFirst.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(args.where).toEqual({ taskId: 1568, cause: TASK_BUDGET_OVERRIDE_CAUSE });
    expect(args.orderBy).toEqual({ createdAt: 'desc' });
  });

  test('ignores a row whose budget is not a positive finite number', async () => {
    transitionFindFirst.mockResolvedValue(override(0));
    expect(await readTaskBudgetOverride(1)).toBeNull();
    transitionFindFirst.mockResolvedValue(override('abc'));
    expect(await readTaskBudgetOverride(1)).toBeNull();
    transitionFindFirst.mockResolvedValue({ metadata: 'not json' });
    expect(await readTaskBudgetOverride(1)).toBeNull();
  });
});

describe('resolveTaskBudgetUsd', () => {
  test('without an override the env budget is used', async () => {
    expect(await resolveTaskBudgetUsd(1568)).toEqual({ budgetUsd: 40, source: 'env' });
  });

  test('an override replaces the env budget', async () => {
    transitionFindFirst.mockResolvedValue(override(100));
    expect(await resolveTaskBudgetUsd(1568)).toEqual({ budgetUsd: 100, source: 'override' });
  });

  test('an unreadable override falls back to the env budget', async () => {
    transitionFindFirst.mockRejectedValue(new Error('db down'));
    expect(await resolveTaskBudgetUsd(1568)).toEqual({ budgetUsd: 40, source: 'env' });
  });
});

describe('resolveTaskBudgetCap with an override', () => {
  test('no override: $82.39 against $40 is capped at economy (the 1568 case)', async () => {
    agentFindMany.mockResolvedValue(spend(82.39));
    const state = await resolveTaskBudgetCap(1568);
    expect(state.capTier).toBe('economy');
    expect(state.budgetUsd).toBe(40);
    expect(state.budgetSource).toBe('env');
  });

  test('override $100: $82.39 is within budget, so no cap', async () => {
    agentFindMany.mockResolvedValue(spend(82.39));
    transitionFindFirst.mockResolvedValue(override(100));
    const state = await resolveTaskBudgetCap(1568);
    expect(state.capTier).toBeUndefined();
    expect(state.budgetUsd).toBe(100);
    expect(state.budgetSource).toBe('override');
  });

  test('override boundaries: exactly 1x is standard, exactly 2x is economy', async () => {
    transitionFindFirst.mockResolvedValue(override(60));
    agentFindMany.mockResolvedValue(spend(60));
    expect((await resolveTaskBudgetCap(1)).capTier).toBe('standard');
    agentFindMany.mockResolvedValue(spend(119.99));
    expect((await resolveTaskBudgetCap(1)).capTier).toBe('standard');
    agentFindMany.mockResolvedValue(spend(120));
    expect((await resolveTaskBudgetCap(1)).capTier).toBe('economy');
  });

  test('a lowered override tightens the cap', async () => {
    transitionFindFirst.mockResolvedValue(override(10));
    agentFindMany.mockResolvedValue(spend(25));
    expect((await resolveTaskBudgetCap(1)).capTier).toBe('economy');
  });

  test('override applies even when the env budget disables the cap', async () => {
    process.env.RAPITAS_TASK_BUDGET_USD = '0';
    transitionFindFirst.mockResolvedValue(override(10));
    agentFindMany.mockResolvedValue(spend(15));
    expect((await resolveTaskBudgetCap(1)).capTier).toBe('standard');
  });
});

describe('taskBudgetHardMultiple', () => {
  test('defaults to 2 and follows the env var', () => {
    expect(taskBudgetHardMultiple()).toBe(2);
    process.env.RAPITAS_TASK_BUDGET_HARD_MULTIPLE = '3';
    expect(taskBudgetHardMultiple()).toBe(3);
  });
});
