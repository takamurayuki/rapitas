/**
 * task-iteration-budget.override.test
 *
 * The iteration budget's cost halt must use the same per-task budget as the
 * routing cap (受入条件1): a task whose budget a person raised to $100 must
 * not be halted at the shared $40 for $50 of windowed spend.
 */
import { describe, test, expect, mock, beforeEach, afterEach, afterAll } from 'bun:test';

const NOW = 1_700_000_000_000;
let effectiveBudget: { budgetUsd: number; source: 'env' | 'override' } = {
  budgetUsd: 40,
  source: 'env',
};
let windowSpend = 50;

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    task: {
      findUnique: mock(() =>
        Promise.resolve({
          workflowStatus: 'plan_approved',
          createdAt: new Date(NOW - 10 * 60_000),
          githubPrId: null,
        }),
      ),
    },
    developerModeConfig: {
      findUnique: mock(() => Promise.resolve({ agentSessions: [{ id: 1 }] })),
    },
    agentExecution: {
      // A `where.command` read asks for the review cost rows: none here.
      findMany: mock((args: { where: { command?: string } }) =>
        Promise.resolve(
          args.where.command
            ? []
            : [
                {
                  id: 1,
                  costUsd: windowSpend,
                  claudeSessionId: null,
                  startedAt: new Date(NOW - 60_000),
                },
              ],
        ),
      ),
    },
    workflowTransition: {
      findFirst: mock(() => Promise.resolve(null)),
      findMany: mock(() => Promise.resolve([])),
    },
    activityLog: { findFirst: mock(() => Promise.resolve(null)) },
  },
}));
const warnings: string[] = [];
const noopLogger = {
  info: () => {},
  warn: (...args: unknown[]) => void warnings.push(String(args[args.length - 1])),
  error: () => {},
  debug: () => {},
};
// A mock gap would fail open and pass every "not halted" expectation silently.
afterEach(() => expect(warnings.filter((w) => w.includes('Read failed'))).toHaveLength(0));
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
const resolveTaskBudgetUsd = mock(async (_taskId: number) => effectiveBudget);
mock.module('./task-budget', () => ({
  getTaskSpendUsd: () => Promise.resolve(windowSpend),
  getTaskSpendUsdSince: () => Promise.resolve(windowSpend),
  resolveTaskBudgetUsd,
  taskBudgetHardMultiple: () => 2,
}));
mock.module('../memory/concern-backlog-service', () => ({
  submitConcern: () => Promise.resolve({ id: 1, outcome: 'created' as const }),
}));

const { resolveIterationBudgetForTask, resolveIterationBudgetState } =
  await import('./task-iteration-budget');

const savedBudget = process.env.RAPITAS_TASK_BUDGET_USD;
beforeEach(() => {
  process.env.RAPITAS_TASK_BUDGET_USD = '40';
  effectiveBudget = { budgetUsd: 40, source: 'env' };
  windowSpend = 50;
  resolveTaskBudgetUsd.mockClear();
});
afterAll(() => {
  if (savedBudget === undefined) delete process.env.RAPITAS_TASK_BUDGET_USD;
  else process.env.RAPITAS_TASK_BUDGET_USD = savedBudget;
});

const pureInput = {
  nowMs: NOW,
  windowStartMs: NOW - 60_000,
  spentUsd: 50,
  attemptsInWindow: 1,
  repeatLoop: null,
  statusRepeatCount: 0,
};

describe('resolveIterationBudgetState — costBudgetUsd', () => {
  test('without a per-task budget the env budget ($40) halts $50 of spend', () => {
    expect(resolveIterationBudgetState(pureInput)).toMatchObject({
      shouldHalt: true,
      haltReason: 'budget_cost_exceeded',
    });
  });

  test('a per-task budget of $100 does not halt $50 of spend', () => {
    expect(resolveIterationBudgetState({ ...pureInput, costBudgetUsd: 100 }).shouldHalt).toBe(
      false,
    );
  });

  test('a lowered per-task budget halts below the env budget', () => {
    expect(
      resolveIterationBudgetState({ ...pureInput, spentUsd: 20, costBudgetUsd: 10 }),
    ).toMatchObject({ shouldHalt: true, haltReason: 'budget_cost_exceeded' });
  });
});

describe('resolveIterationBudgetForTask — reads the effective budget', () => {
  test('override $100: $50 windowed spend at plan_approved is not halted', async () => {
    effectiveBudget = { budgetUsd: 100, source: 'override' };
    const state = await resolveIterationBudgetForTask(1568, {}, NOW);
    expect(state.shouldHalt).toBe(false);
    expect(resolveTaskBudgetUsd).toHaveBeenCalledWith(1568);
  });

  test('no override: the same spend halts on cost', async () => {
    const state = await resolveIterationBudgetForTask(1568, {}, NOW);
    expect(state).toMatchObject({ shouldHalt: true, haltReason: 'budget_cost_exceeded' });
  });
});
