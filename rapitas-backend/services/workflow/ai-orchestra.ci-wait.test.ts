/**
 * ai-orchestra.ci-wait.test
 *
 * Task 1554 R3: a queue item released for CI (phase awaiting_ci) ends as
 * `completed` while its task is still open; AIOrchestra.getState must not
 * count it as a completed task until the task itself is done.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const mockOrchestraSessionFindUnique = mock(() =>
  Promise.resolve<Record<string, unknown> | null>(null),
);
const mockOrchestraSessionUpdate = mock(() => Promise.resolve({}));
const mockOrchestraSessionFindFirst = mock(() =>
  Promise.resolve<Record<string, unknown> | null>(null),
);
const mockTaskFindMany = mock(() => Promise.resolve<Array<{ id: number }>>([]));
const mockTaskUpdate = mock(() => Promise.resolve({}));

mock.module('../../config', () => ({
  prisma: {
    orchestraSession: {
      findUnique: mockOrchestraSessionFindUnique,
      update: mockOrchestraSessionUpdate,
      findFirst: mockOrchestraSessionFindFirst,
    },
    task: { findMany: mockTaskFindMany, update: mockTaskUpdate },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
  getDbProvider: () => 'postgresql',
  getInsensitiveMode: () => 'default',
  getProjectRoot: () => '/tmp/rapitas-test',
}));

const noopLog = {
  info: mock(() => {}),
  warn: mock(() => {}),
  error: mock(() => {}),
  debug: mock(() => {}),
};
mock.module('../../config/logger', () => ({
  createLogger: () => noopLog,
}));

const mockQueue = {
  getSessionItems: mock(() => Promise.resolve<Array<{ status: string }>>([])),
  getQueueState: mock(() =>
    Promise.resolve({ queued: [], running: [], waitingApproval: [], completed: [], failed: [] }),
  ),
  enqueue: mock((opts: { taskId: number }) => Promise.resolve({ id: opts.taskId })),
  recoverStaleItems: mock(() => Promise.resolve(0)),
  setMaxConcurrency: mock(() => {}),
};
mock.module('./workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => mockQueue },
}));

const mockRunner = {
  getStatus: mock(() => ({ isRunning: false, activeItems: 0, processedTotal: 0 })),
  startProcessing: mock(() => {}),
  resumeAfterApproval: mock(() => Promise.resolve(false)),
};
mock.module('./workflow-runner', () => ({
  WorkflowRunner: { getInstance: () => mockRunner },
}));

const mockBroadcast = mock(() => {});
mock.module('../communication/realtime-service', () => ({
  realtimeService: { broadcast: mockBroadcast },
}));

const mockSchedulerRecoverOnStartup = mock(() => Promise.resolve());
mock.module('./auto-run/theme-auto-run-scheduler', () => ({
  ThemeAutoRunScheduler: {
    getInstance: () => ({ recoverOnStartup: mockSchedulerRecoverOnStartup }),
  },
}));

const { AIOrchestra } = await import('./ai-orchestra');

function resetSingleton() {
  (AIOrchestra as unknown as { instance: unknown }).instance = undefined;
}

function resetMocks() {
  mockOrchestraSessionFindUnique.mockReset();
  mockOrchestraSessionFindUnique.mockResolvedValue(null);
  mockOrchestraSessionUpdate.mockReset();
  mockOrchestraSessionUpdate.mockResolvedValue({});
  mockOrchestraSessionFindFirst.mockReset();
  mockOrchestraSessionFindFirst.mockResolvedValue(null);
  mockTaskFindMany.mockReset();
  mockTaskFindMany.mockResolvedValue([]);
  mockTaskUpdate.mockReset();
  mockTaskUpdate.mockResolvedValue({});
  mockQueue.getSessionItems.mockReset();
  mockQueue.getSessionItems.mockResolvedValue([]);
  mockQueue.getQueueState.mockReset();
  mockQueue.getQueueState.mockResolvedValue({
    queued: [],
    running: [],
    waitingApproval: [],
    completed: [],
    failed: [],
  });
  mockQueue.enqueue.mockReset();
  mockQueue.enqueue.mockImplementation((opts: { taskId: number }) =>
    Promise.resolve({ id: opts.taskId }),
  );
  mockQueue.recoverStaleItems.mockReset();
  mockQueue.recoverStaleItems.mockResolvedValue(0);
  mockQueue.setMaxConcurrency.mockClear();
  mockRunner.getStatus.mockReset();
  mockRunner.getStatus.mockReturnValue({ isRunning: false, activeItems: 0, processedTotal: 0 });
  mockRunner.startProcessing.mockClear();
  mockRunner.resumeAfterApproval.mockReset();
  mockRunner.resumeAfterApproval.mockResolvedValue(false);
  mockBroadcast.mockClear();
  mockSchedulerRecoverOnStartup.mockReset();
  mockSchedulerRecoverOnStartup.mockResolvedValue(undefined);
  noopLog.info.mockClear();
  noopLog.warn.mockClear();
  resetSingleton();
}

beforeEach(resetMocks);

describe('task 1554 R3: CI-wait releases are not completions', () => {
  async function stateWith(items: Array<Record<string, unknown>>, doneTaskIds: number[]) {
    mockOrchestraSessionFindFirst.mockResolvedValue({
      id: 9,
      status: 'conducting',
      maxConcurrency: 2,
    });
    const orchestra = AIOrchestra.getInstance();
    await orchestra.recoverOnStartup();
    mockOrchestraSessionFindUnique.mockResolvedValue({
      id: 9,
      status: 'conducting',
      totalTasks: 3,
      startedAt: new Date('2026-01-01T00:00:00Z'),
    });
    mockQueue.getSessionItems.mockResolvedValue(items);
    mockTaskFindMany.mockResolvedValue(doneTaskIds.map((id) => ({ id })));
    return (await orchestra.getState()).session;
  }

  test('an awaiting_ci item of an open task is not counted', async () => {
    const session = await stateWith(
      [{ status: 'completed', taskId: 1, currentPhase: 'awaiting_ci' }],
      [],
    );
    expect(session?.completedTasks).toBe(0);
  });

  test('once the task is done it counts once, even with repeated release history', async () => {
    const session = await stateWith(
      [
        { status: 'completed', taskId: 1, currentPhase: 'awaiting_ci' },
        { status: 'completed', taskId: 1, currentPhase: 'awaiting_ci' },
        { status: 'completed', taskId: 2, currentPhase: 'verify_done' },
      ],
      [1],
    );
    expect(session?.completedTasks).toBe(2);
  });
});
