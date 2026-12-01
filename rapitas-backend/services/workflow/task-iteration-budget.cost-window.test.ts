/**
 * task-iteration-budget cost-window テスト
 *
 * resolveIterationBudgetForTask の budget_cost_exceeded 判定が、タスクの生涯コスト
 * ではなく現在の反復窓(直近の task_retried / question_resolved 以降)のコストで
 * 行われることを検証する。生涯合計で判定すると、一度予算を超えたタスクは
 * 再試行・回答後も選定のたびに再停止する(2026-09-20 #996)。
 */
import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';

const WINDOW_START_MS = 1_000_000;
const NOW_MS = WINDOW_START_MS + 60_000;

const mockTaskFindUnique = mock(() =>
  Promise.resolve({ workflowStatus: 'plan_approved', createdAt: new Date(0) }),
);
const mockTransitionFindFirst = mock(() =>
  Promise.resolve({ createdAt: new Date(WINDOW_START_MS) }),
);
const mockTransitionFindMany = mock(() => Promise.resolve([]));
/** The task's execution rows. */
const mockExecRows = mock(() =>
  Promise.resolve([] as Array<{ costUsd: number; startedAt?: Date }>),
);

mock.module('../../config/database', () => ({
  prisma: {
    task: { findUnique: mockTaskFindUnique },
    developerModeConfig: {
      findUnique: mock(() => Promise.resolve({ agentSessions: [{ id: 1 }] })),
    },
    agentExecution: {
      // A `where.command` read asks for the review cost rows: none here.
      findMany: mock((args: { where: { command?: string } }) =>
        args.where.command ? Promise.resolve([]) : mockExecRows(),
      ),
    },
    workflowTransition: { findFirst: mockTransitionFindFirst, findMany: mockTransitionFindMany },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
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
mock.module('../memory/concern-backlog-service', () => ({
  submitConcern: mock(() => Promise.resolve({ id: 1, outcome: 'created' })),
}));

const { resolveIterationBudgetForTask } = await import('./task-iteration-budget');

describe('resolveIterationBudgetForTask — cost is windowed', () => {
  beforeEach(() => {
    delete process.env.RAPITAS_TASK_BUDGET_USD;
    mockExecRows.mockReset();
    mockExecRows.mockResolvedValue([]);
  });

  test('rows from before the window count as neither cost nor attempts', async () => {
    mockExecRows.mockResolvedValue(
      Array.from({ length: 8 }, () => ({ costUsd: 26, startedAt: new Date(WINDOW_START_MS - 1) })),
    );
    const state = await resolveIterationBudgetForTask(996, {}, NOW_MS);
    expect(state.shouldHalt).toBe(false);
  });

  test('does not halt when the window spend is under budget (lifetime spend is irrelevant)', async () => {
    // What the DB returns for the windowed query: only the post-reset executions.
    mockExecRows.mockResolvedValue([{ costUsd: 0.5 }]);
    const state = await resolveIterationBudgetForTask(996, {}, NOW_MS);
    expect(state.shouldHalt).toBe(false);
  });

  test('still halts when the window spend itself exceeds the budget', async () => {
    mockExecRows.mockResolvedValue([{ costUsd: 20 }, { costUsd: 6 }]);
    const state = await resolveIterationBudgetForTask(996, {}, NOW_MS);
    expect(state).toMatchObject({ shouldHalt: true, haltReason: 'budget_cost_exceeded' });
  });

  // task 1060 (2026-09-24): verified diff, PR not yet created, halted one
  // minute after verify_done — stop-execution then cut the publication epilogue.
  test('verify_done で PR 未作成なら費用超過でも停止せず公開工程を通す', async () => {
    mockExecRows.mockResolvedValue([{ costUsd: 26 }]);
    mockTaskFindUnique.mockResolvedValueOnce({
      workflowStatus: 'verify_done',
      createdAt: new Date(0),
      githubPrId: null,
    });
    const state = await resolveIterationBudgetForTask(1060, {}, NOW_MS);
    expect(state.shouldHalt).toBe(false);
  });

  // 1060 again, 23:32: PR #806 opened and the cost halt fired the same minute,
  // stranding a green PR that only the agent-free merge watcher still had to handle.
  test('verify_done で PR 作成済み(merge 待ち)でも費用軸は停止しない', async () => {
    mockExecRows.mockResolvedValue([{ costUsd: 26 }]);
    mockTaskFindUnique.mockResolvedValueOnce({
      workflowStatus: 'verify_done',
      createdAt: new Date(0),
      githubPrId: 806,
    });
    const state = await resolveIterationBudgetForTask(1060, {}, NOW_MS);
    expect(state.shouldHalt).toBe(false);
  });

  test('ci_repair で実装者ステータスに戻れば費用軸は従来どおり停止する', async () => {
    mockExecRows.mockResolvedValue([{ costUsd: 26 }]);
    mockTaskFindUnique.mockResolvedValueOnce({
      workflowStatus: 'plan_approved',
      createdAt: new Date(0),
      githubPrId: 806,
    });
    const state = await resolveIterationBudgetForTask(1060, {}, NOW_MS);
    expect(state).toMatchObject({ shouldHalt: true, haltReason: 'budget_cost_exceeded' });
  });
});
