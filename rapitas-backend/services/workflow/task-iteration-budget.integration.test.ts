/**
 * task-iteration-budget integration テスト
 *
 * resolveIterationBudgetForTask を prisma モックで通し、task 984/986 相当の
 * 遷移列(reset→再実行で同じ status を 2 周)が既定閾値で halt されないこと、
 * 真の往復は no_progress で halt され diagnostics が付くことを検証する。
 */
import { describe, test, expect, mock, beforeAll, afterAll, afterEach } from 'bun:test';

const NOW = 1_700_000_000_000;
const taskRow = { workflowStatus: 'verify_done', createdAt: new Date(NOW - 30 * 60_000) };
let transitions: Array<{
  cause: string | null;
  createdAt: Date;
  actor: string | null;
  invariantViolation: string | null;
  fromStatus: string | null;
  toStatus: string;
}> = [];
let attempts = 4;

// Partial mocks throw "export not found" at load time when this file runs on
// its own (the budget module's import chain reaches the config index).
mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    task: { findUnique: mock(() => Promise.resolve(taskRow)) },
    developerModeConfig: {
      findUnique: mock(() => Promise.resolve({ agentSessions: [{ id: 1 }] })),
    },
    agentExecution: {
      // A `where.command` read asks for the review cost rows: none here.
      findMany: mock((args: { where: { command?: string } }) =>
        Promise.resolve(
          args.where.command
            ? []
            : Array.from({ length: attempts }, (_, i) => ({
                id: i + 1,
                costUsd: 0,
                claudeSessionId: null,
                // Time-axis clock: a dense run within the last hour.
                startedAt: new Date(NOW - (i + 1) * 60_000),
              })),
        ),
      ),
    },
    workflowTransition: {
      findFirst: mock(() => Promise.resolve(null)),
      findMany: mock(() => Promise.resolve(transitions)),
    },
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
mock.module('./task-budget', () => ({
  getTaskSpendUsd: () => Promise.resolve(0),
  getTaskSpendUsdSince: () => Promise.resolve(0),
  resolveTaskBudgetUsd: () => Promise.resolve({ budgetUsd: 25, source: 'env' as const }),
  taskBudgetHardMultiple: () => 2,
}));
mock.module('../memory/concern-backlog-service', () => ({
  submitConcern: () => Promise.resolve({ id: 1, outcome: 'created' as const }),
}));

const { resolveIterationBudgetForTask } = await import('./task-iteration-budget');

const ENV_KEYS = [
  'RAPITAS_ITERATION_NO_PROGRESS_STATUS_REPEAT_MIN',
  'RAPITAS_ITERATION_NO_PROGRESS_ATTEMPTS_MIN',
  'RAPITAS_ITERATION_ATTEMPTS_BUDGET',
  'RAPITAS_ITERATION_TIME_BUDGET_MS',
  'RAPITAS_TASK_BUDGET_USD',
] as const;
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

let minute = 0;
function tr(fromStatus: string | null, toStatus: string, cause: string) {
  minute += 1;
  return {
    cause,
    createdAt: new Date(NOW - (60 - minute) * 30_000),
    actor: 'system',
    invariantViolation: null,
    fromStatus,
    toStatus,
  };
}

describe('resolveIterationBudgetForTask — 既定閾値', () => {
  test('984/986 相当(reset を挟んだ 2 周の前進)は attempts 4 でも halt しない', async () => {
    minute = 0;
    attempts = 4;
    transitions = [
      tr('draft', 'research_done', 'phase_completed'),
      tr('research_done', 'in_progress', 'phase_completed'),
      tr('in_progress', 'verify_done', 'phase_completed'),
      tr('verify_done', 'draft', 'stale_terminal_reset'),
      tr('draft', 'research_done', 'phase_completed'),
      tr('research_done', 'in_progress', 'phase_completed'),
      tr('in_progress', 'verify_done', 'phase_completed'),
    ];
    const state = await resolveIterationBudgetForTask(70001, {}, NOW);
    expect(state.shouldHalt).toBe(false);
  });

  test('verify_done↔in_progress の往復は no_progress で halt し diagnostics を返す', async () => {
    minute = 0;
    attempts = 3;
    transitions = [
      tr('in_progress', 'verify_done', 'file_saved:verify'),
      tr('verify_done', 'in_progress', 'file_saved:impl'),
      tr('in_progress', 'verify_done', 'file_saved:verify'),
      tr('verify_done', 'in_progress', 'file_saved:impl'),
    ];
    const state = await resolveIterationBudgetForTask(70002, {}, NOW);
    expect(state.haltReason).toBe('no_progress');
    expect(state.diagnostics).toEqual({ statusRepeatCount: 2, attempts: 3, repeatLoop: null });
  });
});
