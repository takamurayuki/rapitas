/**
 * task-budget-notice.test
 *
 * Budget-ratio notices (受入条件2): one notice when spend reaches 1.5x the
 * effective budget and one before a downgraded model launches at 2x, each
 * once per budget. Every notice links to the task and carries the override
 * procedure, so the person told can raise the budget.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger, logger: noopLogger }));

type Row = { metadata: string };
let ledger: Row[] = [];
let ledgerDown = false;
mock.module('../../config/database', () => ({
  prisma: {
    workflowTransition: {
      findMany: async () => {
        if (ledgerDown) throw new Error('db down');
        return ledger;
      },
    },
  },
}));
const recordTransition = mock(async (p: Record<string, unknown>) => {
  ledger.push({ metadata: JSON.stringify(p.metadata) });
});
mock.module('./transition-recorder', () => ({ recordTransition }));
const createNotification = mock(async (_p: Record<string, unknown>) => ({ id: 1 }));
mock.module('../communication/notification-service', () => ({ createNotification }));
let hardMultiple = 2;
mock.module('./task-budget', () => ({
  taskBudgetHardMultiple: () => hardMultiple,
  resolveTaskBudgetUsd: async () => ({ budgetUsd: 40, source: 'env' as const }),
  resolveTaskBudgetCap: async () => ({ spentUsd: 0, budgetUsd: 40 }),
  getTaskSpendUsd: async () => 0,
  getTaskSpendUsdSince: async () => 0,
}));

const { reportBudgetStageNotices, reportBudgetHoldNotice, TASK_BUDGET_NOTICE_CAUSE } =
  await import('./task-budget-notice');

/** Let the fire-and-forget notification import settle. */
const settle = () => new Promise((r) => setTimeout(r, 10));
const notices = () => createNotification.mock.calls.map((c) => c[0] as Record<string, unknown>);

beforeEach(() => {
  ledger = [];
  ledgerDown = false;
  hardMultiple = 2;
  recordTransition.mockClear();
  createNotification.mockClear();
});

const base = { taskId: 1568, budgetUsd: 40, workflowStatus: 'in_progress' };
const launch = { role: 'verifier', modelId: 'gpt-6.1-sol' };

describe('reportBudgetStageNotices', () => {
  test('below 1.5x nothing is reported', async () => {
    expect(await reportBudgetStageNotices({ ...base, spentUsd: 59.99, launch })).toEqual([]);
    await settle();
    expect(createNotification).not.toHaveBeenCalled();
  });

  test('at 1.5x one warn notice, and none on the next call', async () => {
    expect(await reportBudgetStageNotices({ ...base, spentUsd: 60 })).toEqual(['warn']);
    expect(await reportBudgetStageNotices({ ...base, spentUsd: 65 })).toEqual([]);
    await settle();
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(recordTransition.mock.calls[0]?.[0]).toMatchObject({
      cause: TASK_BUDGET_NOTICE_CAUSE,
      fromStatus: 'in_progress',
      toStatus: 'in_progress',
      metadata: { stage: 'warn', budgetUsd: 40, spentUsd: 60 },
    });
  });

  test('at 2x with a launch: warn then hard, one each', async () => {
    expect(await reportBudgetStageNotices({ ...base, spentUsd: 82.39, launch })).toEqual([
      'warn',
      'hard',
    ]);
    expect(await reportBudgetStageNotices({ ...base, spentUsd: 90, launch })).toEqual([]);
    await settle();
    expect(notices()).toHaveLength(2);
    expect(String(notices()[1]?.message)).toContain('gpt-6.1-sol');
  });

  test('at 2x without a launch only warn is reported (explicit models are not downgraded)', async () => {
    expect(await reportBudgetStageNotices({ ...base, spentUsd: 82.39 })).toEqual(['warn']);
  });

  test('raising the budget re-arms the notices', async () => {
    await reportBudgetStageNotices({ ...base, spentUsd: 82.39, launch });
    expect(
      await reportBudgetStageNotices({ ...base, budgetUsd: 50, spentUsd: 100, launch }),
    ).toEqual(['warn', 'hard']);
  });

  test('every notice links to the task panel and carries the override procedure', async () => {
    await reportBudgetStageNotices({ ...base, spentUsd: 82.39, launch });
    await settle();
    for (const n of notices()) {
      expect(n.link).toBe('/?panel=1568');
      expect(String(n.message)).toContain('/workflow/tasks/1568/budget-override');
      expect(String(n.message)).toContain('X-Rapitas-Source');
      expect((n.metadata as Record<string, unknown>).reason).toBe(TASK_BUDGET_NOTICE_CAUSE);
    }
  });

  test('a hard multiple at or below 1.5 skips warn', async () => {
    hardMultiple = 1.5;
    expect(await reportBudgetStageNotices({ ...base, spentUsd: 60, launch })).toEqual(['hard']);
  });

  test('an unreadable ledger reports nothing and does not throw', async () => {
    ledgerDown = true;
    expect(await reportBudgetStageNotices({ ...base, spentUsd: 100, launch })).toEqual([]);
  });

  test('a disabled budget (0) reports nothing', async () => {
    expect(
      await reportBudgetStageNotices({ ...base, budgetUsd: 0, spentUsd: 100, launch }),
    ).toEqual([]);
  });
});

describe('reportBudgetHoldNotice', () => {
  test('sends one hold notice with the procedure and records the hard stage', async () => {
    await reportBudgetHoldNotice({
      ...base,
      spentUsd: 82.39,
      role: 'verifier',
      modelId: 'gpt-6.1-sol',
      executorModelId: 'gpt-6-astra',
      detail: 'verifier のモデル gpt-6.1-sol（standard）が実行役 gpt-6-astra（premium）を下回る',
    });
    await settle();
    expect(notices()).toHaveLength(1);
    const n = notices()[0] ?? {};
    expect(n.link).toBe('/?panel=1568');
    expect(String(n.message)).toContain('budget-override');
    expect(String(n.message)).toContain('gpt-6-astra');
    // A later launch at the same budget must not send a separate hard notice.
    expect(await reportBudgetStageNotices({ ...base, spentUsd: 82.39, launch })).toEqual(['warn']);
  });
});
