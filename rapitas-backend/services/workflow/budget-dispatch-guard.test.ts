/**
 * budget-dispatch-guard.test
 *
 * The before-launch budget guard (受入条件2・3): when the budget cap has
 * downgraded a review role below the implementer's tier, the verifier is not
 * launched — the task is halted, the hold is recorded and a person is told.
 * Every other launch proceeds, with the budget notices it is due.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { ExecutorRef } from '../ai/model-tier-table/seat-planner';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger, logger: noopLogger }));

let updateCount = 1;
const updateMany = mock(async (_a: Record<string, unknown>) => ({ count: updateCount }));
mock.module('../../config/database', () => ({
  prisma: {
    task: {
      findUnique: async () => ({ workflowStatus: 'in_progress' }),
      updateMany,
    },
  },
}));

type Cap = { spentUsd: number; budgetUsd: number; capTier?: string; spendUnknown?: boolean };
let cap: Cap = { spentUsd: 82.39, budgetUsd: 40, capTier: 'economy' };
let capThrows = false;
mock.module('./task-budget', () => ({
  resolveTaskBudgetCap: async () => {
    if (capThrows) throw new Error('boom');
    return cap;
  },
  resolveTaskBudgetUsd: async () => ({ budgetUsd: cap.budgetUsd, source: 'env' as const }),
  taskBudgetHardMultiple: () => 2,
  getTaskSpendUsd: async () => cap.spentUsd,
  getTaskSpendUsdSince: async () => cap.spentUsd,
}));

let executor: ExecutorRef = {
  modelId: 'gpt-6-astra',
  vendor: 'openai',
  tier: 'premium',
  verified: true,
};
mock.module('../ai/model-tier-table/executor-model', () => ({
  resolveExecutor: async () => executor,
  resolveExecutorModel: async () => executor.modelId,
}));

const reportBudgetStageNotices = mock(async (_p: Record<string, unknown>) => [] as string[]);
const reportBudgetHoldNotice = mock(async (_p: Record<string, unknown>) => undefined);
mock.module('./task-budget-notice', () => ({
  reportBudgetStageNotices,
  reportBudgetHoldNotice,
  budgetOverrideProcedure: () => '',
  TASK_BUDGET_NOTICE_CAUSE: 'task_budget_notice',
  BUDGET_WARN_RATIO: 1.5,
}));
let transitionFails = false;
const recordTransition = mock(async (_p: Record<string, unknown>) => {
  if (transitionFails) throw new Error('write failed');
});
mock.module('./transition-recorder', () => ({ recordTransition }));

const { guardBudgetBeforeDispatch, BUDGET_VERIFIER_TIER_HOLD, BUDGET_VERIFIER_TIER_HELD_CAUSE } =
  await import('./budget-dispatch-guard');

const verifierInput = {
  taskId: 1568,
  role: 'verifier',
  modelId: 'gpt-6.1-sol',
  modelSource: 'routed' as const,
  source: 'orchestrator' as const,
};

beforeEach(() => {
  cap = { spentUsd: 82.39, budgetUsd: 40, capTier: 'economy' };
  capThrows = false;
  updateCount = 1;
  transitionFails = false;
  executor = { modelId: 'gpt-6-astra', vendor: 'openai', tier: 'premium', verified: true };
  updateMany.mockClear();
  recordTransition.mockClear();
  reportBudgetStageNotices.mockClear();
  reportBudgetHoldNotice.mockClear();
});

describe('guardBudgetBeforeDispatch — stop', () => {
  test('economy-capped verifier below a premium executor is stopped, recorded and notified once', async () => {
    const result = await guardBudgetBeforeDispatch(verifierInput);
    expect(result).toMatchObject({ proceed: false, reason: BUDGET_VERIFIER_TIER_HOLD });

    expect(updateMany).toHaveBeenCalledTimes(1);
    const args = updateMany.mock.calls[0]?.[0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(args.where).toEqual({ id: 1568, haltReason: null });
    expect(args.data.haltReason).toBe(BUDGET_VERIFIER_TIER_HOLD);
    expect(JSON.parse(String(args.data.resumeCondition))).toMatchObject({
      requiresNewHypothesis: false,
    });

    expect(recordTransition).toHaveBeenCalledTimes(1);
    expect(recordTransition.mock.calls[0]?.[0]).toMatchObject({
      cause: BUDGET_VERIFIER_TIER_HELD_CAUSE,
      metadata: {
        role: 'verifier',
        model: 'gpt-6.1-sol',
        executorModel: 'gpt-6-astra',
        resumeStatus: 'in_progress',
        source: 'orchestrator',
      },
    });
    expect(reportBudgetHoldNotice).toHaveBeenCalledTimes(1);
    // The hard launch notice is not sent for a model that will not launch.
    for (const call of reportBudgetStageNotices.mock.calls) {
      expect((call[0] as Record<string, unknown>).launch).toBeUndefined();
    }
  });

  test('another halt already written (count 0): still not launched, nothing recorded', async () => {
    updateCount = 0;
    expect((await guardBudgetBeforeDispatch(verifierInput)).proceed).toBe(false);
    expect(recordTransition).not.toHaveBeenCalled();
    expect(reportBudgetHoldNotice).not.toHaveBeenCalled();
  });

  test('a failed transition write keeps the stop', async () => {
    transitionFails = true;
    expect((await guardBudgetBeforeDispatch(verifierInput)).proceed).toBe(false);
  });

  test('an unverified executor counts as premium', async () => {
    executor = { modelId: null, vendor: null, tier: 'premium', verified: false };
    expect((await guardBudgetBeforeDispatch(verifierInput)).proceed).toBe(false);
  });
});

describe('guardBudgetBeforeDispatch — proceed', () => {
  test('the implementer under the same cap proceeds, with the hard launch notice due', async () => {
    const result = await guardBudgetBeforeDispatch({ ...verifierInput, role: 'implementer' });
    expect(result).toEqual({ proceed: true });
    expect(updateMany).not.toHaveBeenCalled();
    expect(reportBudgetStageNotices).toHaveBeenCalledTimes(1);
    expect(reportBudgetStageNotices.mock.calls[0]?.[0]).toMatchObject({
      taskId: 1568,
      spentUsd: 82.39,
      budgetUsd: 40,
      launch: { role: 'implementer', modelId: 'gpt-6.1-sol' },
    });
  });

  test('a standard cap lifted for a review role (premium verifier) proceeds', async () => {
    cap = { spentUsd: 50, budgetUsd: 40, capTier: 'standard' };
    const result = await guardBudgetBeforeDispatch({
      ...verifierInput,
      modelId: 'claude-opus-5-5',
    });
    expect(result).toEqual({ proceed: true });
  });

  test('no budget cap: an otherwise ineligible verifier is left to the after-run gate', async () => {
    cap = { spentUsd: 10, budgetUsd: 40 };
    expect((await guardBudgetBeforeDispatch(verifierInput)).proceed).toBe(true);
  });

  test('a standard executor is not undercut by a standard verifier', async () => {
    executor = {
      modelId: 'claude-sonnet-5-5',
      vendor: 'anthropic',
      tier: 'standard',
      verified: true,
    };
    cap = { spentUsd: 50, budgetUsd: 40, capTier: 'standard' };
    expect((await guardBudgetBeforeDispatch(verifierInput)).proceed).toBe(true);
  });

  test('an explicit model is never stopped and gets only the warn notice', async () => {
    const result = await guardBudgetBeforeDispatch({ ...verifierInput, modelSource: 'explicit' });
    expect(result).toEqual({ proceed: true });
    expect((reportBudgetStageNotices.mock.calls[0]?.[0] as Record<string, unknown>).launch).toBe(
      undefined,
    );
  });

  test('a null model (CLI default) cannot be judged and proceeds', async () => {
    expect((await guardBudgetBeforeDispatch({ ...verifierInput, modelId: null })).proceed).toBe(
      true,
    );
  });

  test('an unknown spend proceeds without notices', async () => {
    cap = { spentUsd: 0, budgetUsd: 40, spendUnknown: true };
    expect((await guardBudgetBeforeDispatch(verifierInput)).proceed).toBe(true);
    expect(reportBudgetStageNotices).not.toHaveBeenCalled();
  });

  test('a disabled budget proceeds', async () => {
    cap = { spentUsd: 100, budgetUsd: 0 };
    expect((await guardBudgetBeforeDispatch(verifierInput)).proceed).toBe(true);
  });

  test('an unexpected error proceeds', async () => {
    capThrows = true;
    expect((await guardBudgetBeforeDispatch(verifierInput)).proceed).toBe(true);
  });
});
