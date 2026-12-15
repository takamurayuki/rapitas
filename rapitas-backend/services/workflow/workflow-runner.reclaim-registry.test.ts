/**
 * workflow-runner.reclaim-registry.test
 *
 * Task 1618: the in-memory execution registry is kept per CLAIM (item id + startedAt), so an old
 * execution of a re-claimed item can neither remove the new registration nor hide it from stop.
 * Interleavings are forced with a held advance and a hook inside the stale-check query.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { QueueItem } from './workflow-queue';
import type { WorkflowAdvanceResult } from './workflow-types';

// NOTE: The runner reads the restart-wait state from RAPITAS_DATA_DIR; a live system's active wait
// would otherwise refuse every dispatch in this test.
const dataDir = mkdtempSync(join(tmpdir(), 'rapitas-reclaim-registry-'));
const savedDataDir = process.env.RAPITAS_DATA_DIR;
process.env.RAPITAS_DATA_DIR = dataDir;
afterAll(() => {
  if (savedDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = savedDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const logger = { info() {}, debug() {}, warn() {}, error() {} };
mock.module('../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '/tmp/fake-backend.log',
}));

let onFindMany: () => void = () => {};
mock.module('../../config', () => ({
  prisma: {
    task: { findUnique: async () => null, update: async () => ({}) },
    userSettings: { findFirst: async () => null },
    workflowQueueItem: {
      findMany: async () => {
        onFindMany();
        return [];
      },
    },
  },
  ensureDatabaseConnection: async () => {},
  logger,
  createLogger: () => logger,
  getDbProvider: () => 'postgresql',
  getInsensitiveMode: () => 'default',
  getProjectRoot: () => '/tmp/rapitas-test',
}));

mock.module('../task/task-resolver', () => ({
  resolveTaskWorkflowState: async () => ({
    id: 9,
    status: 'in-progress',
    workflowStatus: 'in_progress',
    workflowMode: null,
    parentId: null,
  }),
  taskRowConfirmedAbsent: async () => false,
  resolveTaskForPlanApproval: async () => null,
  resolveTaskWithTheme: async () => null,
  resolveTaskWithThemeAndCategory: async () => null,
  resolveTaskForExecution: async () => null,
  resolveTaskWorkingDirectory: async () => null,
  resolveTaskTitle: async () => null,
  resolveTaskThemeId: async () => null,
  resolveTaskForComplexityAnalysis: async () => null,
  resolveTaskSubtaskInfo: async () => null,
  resolveTaskForAutoMerge: async () => null,
  resolveTaskForLearning: async () => null,
}));

const queueMock = {
  getMaxConcurrency: () => 1,
  dequeue: mock(async (): Promise<QueueItem | null> => null),
  updateStatus: mock(async () => ({})),
  retryIfPossible: mock(async () => false),
};
mock.module('./workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => queueMock },
}));

/** One resolver per started advance, in start order. */
const finishers: Array<() => void> = [];
const advanceWorkflowMock = mock(
  () =>
    new Promise<WorkflowAdvanceResult>((resolve) => {
      finishers.push(() =>
        resolve({ success: true, skipped: true, role: 'implementer', status: 'in_progress' }),
      );
    }),
);
mock.module('./workflow-orchestrator', () => ({
  WorkflowOrchestrator: { getInstance: () => ({ advanceWorkflow: advanceWorkflowMock }) },
}));
mock.module('../agents/execution-timeouts', () => ({
  DEFAULT_PHASE_TIMEOUT_MS: 30 * 60 * 1000,
  getPhaseTimeoutMs: () => 5000,
  // Above the real floor (8 min): the verify preparation limit is derived from it (task 1860).
  getWorkflowLockTtlMs: () => 35 * 60 * 1000,
  getAgentTimeoutMs: () => 4000,
}));
mock.module('./workflow-runner-events', () => ({
  logPhaseTransition: async () => {},
  broadcastRunnerStatus: () => {},
  broadcastItemUpdate: () => {},
}));
mock.module('../agents/stop-task-agents', () => ({
  stopTaskAgents: async () => ({ stoppedCount: 0, executionIds: [] }),
  stopThemeAgents: async () => ({ stoppedCount: 0, executionIds: [] }),
}));

const { WorkflowRunner } = await import('./workflow-runner');

interface Exec {
  abortController: AbortController;
}
interface Internals {
  running: boolean;
  activeExecutions: Map<unknown, Exec>;
  executeWorkflowItem(item: QueueItem): Promise<void>;
  registerExecution(item: QueueItem): Exec;
  processQueue(): Promise<void>;
  abortTask(taskId: number): number;
}

const T1 = new Date('2026-11-29T00:00:00.000Z');
const T2 = new Date('2026-11-29T00:05:00.000Z');

function queueItem(startedAt: Date): QueueItem {
  return {
    id: 7,
    taskId: 9,
    orchestraSessionId: null,
    priority: 0,
    status: 'running',
    currentPhase: 'in_progress',
    dependencies: [],
    retryCount: 0,
    maxRetries: 3,
    errorMessage: null,
    queuedAt: T1,
    startedAt,
    completedAt: null,
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil: not met');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

let runner: Internals;
const executions = () => [...runner.activeExecutions.values()];

beforeEach(() => {
  (WorkflowRunner as unknown as { instance: unknown }).instance = undefined;
  runner = WorkflowRunner.getInstance() as unknown as Internals;
  finishers.length = 0;
  onFindMany = () => {};
});

describe('execution registry per claim (task 1618)', () => {
  test('claim, re-claim, old run ends, user stop: the new registration stays and is aborted', async () => {
    const oldRun = runner.executeWorkflowItem(queueItem(T1));
    await waitUntil(() => finishers.length === 1);
    const newRun = runner.executeWorkflowItem(queueItem(T2));
    const newExec = executions().at(-1)!;
    await waitUntil(() => finishers.length === 2);

    finishers[0]();
    await oldRun;

    expect(executions()).toEqual([newExec]);
    expect(runner.abortTask(9)).toBe(1);
    expect(newExec.abortController.signal.aborted).toBe(true);
    finishers[1]();
    await newRun;
    expect(executions()).toEqual([]);
  });

  test('a registration made while the stale check is querying is not dropped', async () => {
    runner.registerExecution(queueItem(T1));
    let newExec: Exec | undefined;
    onFindMany = () => {
      newExec = runner.registerExecution(queueItem(T2));
    };
    runner.running = true;

    await runner.processQueue();

    expect(newExec).toBeDefined();
    expect(executions()).toEqual([newExec!]);
  });
});
