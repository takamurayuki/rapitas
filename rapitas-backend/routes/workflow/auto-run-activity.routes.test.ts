/**
 * auto-run-activity routes test
 *
 * GET /workflow/auto-run-activity: the read-only snapshot the desktop's dev
 * Quit uses to decide whether to ask before stopping. A failed read must never
 * look like "nothing is running".
 *
 * NOTE: Only the IPC channel, the database and the in-process orchestrators are
 * faked. The execution collection and the worker queries are the real ones,
 * because one of the real reads turns a failure into an empty list and a stub
 * of the route's direct dependency cannot catch that.
 */
import { describe, expect, test, mock, beforeEach } from 'bun:test';

const countAutoRuns = mock((_args: unknown) => Promise.resolve(0));
const findExecutions = mock((_args: unknown): Promise<unknown[]> => Promise.resolve([]));
const ipc = mock((_type: string): Promise<unknown> => Promise.resolve([]));
const workerState = { isWorkerReady: true, isShuttingDown: false };
let mainExecutions: Array<{ executionId: number }> = [];

// NOTE: only reads exist on these fakes, so any write by the route would throw
// and surface as a null count in these assertions.
mock.module('../../config', () => ({
  prisma: { themeAutoRun: { count: countAutoRuns } },
}));
mock.module('../../config/database', () => ({
  prisma: { agentExecution: { findMany: findExecutions } },
}));
const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => silent, logger: silent }));

const { AgentWorkerManagerQueries } =
  await import('../../services/agents/agent-worker-manager-queries');

class FakeChannelWorker extends AgentWorkerManagerQueries {
  protected state = workerState as unknown as AgentWorkerManagerQueries['state'];
  protected ipc(type: string): Promise<unknown> {
    return ipc(type);
  }
}

mock.module('../../services/core/orchestrator-instance', () => ({
  orchestrator: new FakeChannelWorker(),
}));
mock.module('../../services/agents/agent-orchestrator', () => ({
  AgentOrchestrator: { getInstance: () => ({ getActiveAgentInfos: () => mainExecutions }) },
}));
mock.module('../../services/workflow/workflow-runner', () => ({
  WorkflowRunner: {
    getInstance: () => ({ getActiveTaskIds: () => [], getActiveRegistrations: () => [] }),
  },
}));

const { default: autoRunActivityRoutes } = await import('./auto-run-activity.routes');
const { registerExecution, resetExecutionLedger } =
  await import('../../services/scheduling/auto-restart-merged-code/execution-ledger');

async function snapshot(): Promise<{ status: number; body: unknown }> {
  const res = await autoRunActivityRoutes.handle(
    new Request('http://localhost/workflow/auto-run-activity'),
  );
  return { status: res.status, body: await res.json() };
}

/** The answer when the auto-runs were read but the live executions were not. */
const executionsUnknown = (runningAutoRuns: number) => ({
  status: 200,
  body: { runningAutoRuns, activeExecutions: null, activeExecutionsDegraded: true },
});

describe('GET /workflow/auto-run-activity', () => {
  beforeEach(() => {
    countAutoRuns.mockReset();
    countAutoRuns.mockResolvedValue(0);
    findExecutions.mockReset();
    findExecutions.mockResolvedValue([]);
    ipc.mockReset();
    ipc.mockResolvedValue([]);
    workerState.isWorkerReady = true;
    workerState.isShuttingDown = false;
    mainExecutions = [];
    resetExecutionLedger();
  });

  test('counts running auto-runs and each live execution once', async () => {
    countAutoRuns.mockResolvedValue(2);
    ipc.mockResolvedValue([{ executionId: 11 }, { executionId: 12 }]);
    mainExecutions = [{ executionId: 12 }, { executionId: 13 }];

    expect(await snapshot()).toEqual({
      status: 200,
      body: { runningAutoRuns: 2, activeExecutions: 3, activeExecutionsDegraded: false },
    });
    expect(countAutoRuns.mock.calls).toEqual([[{ where: { status: 'running' } }]]);
  });

  test('counts a registration that has no execution yet', async () => {
    const release = registerExecution(72);
    try {
      expect((await snapshot()).body).toMatchObject({ activeExecutions: 1 });
    } finally {
      release();
    }
  });

  test('reports zero when nothing is running', async () => {
    expect((await snapshot()).body).toEqual({
      runningAutoRuns: 0,
      activeExecutions: 0,
      activeExecutionsDegraded: false,
    });
  });

  test('is degraded, not zero, when the worker IPC fails', async () => {
    ipc.mockRejectedValue(new Error('IPC timeout'));

    expect(await snapshot()).toEqual(executionsUnknown(0));
  });

  test('is degraded, not zero, while the worker is not ready or shutting down', async () => {
    workerState.isWorkerReady = false;
    expect(await snapshot()).toEqual(executionsUnknown(0));

    workerState.isWorkerReady = true;
    workerState.isShuttingDown = true;
    expect(await snapshot()).toEqual(executionsUnknown(0));
  });

  test('is degraded when the coverage query for registrations fails', async () => {
    countAutoRuns.mockResolvedValue(1);
    ipc.mockResolvedValue([{ executionId: 5 }]);
    findExecutions.mockRejectedValue(new Error('db down'));
    const release = registerExecution(72);
    try {
      expect(await snapshot()).toEqual(executionsUnknown(1));
    } finally {
      release();
    }
  });

  test('reports null, not zero, when the auto-run count fails', async () => {
    countAutoRuns.mockRejectedValue(new Error('db down'));
    mainExecutions = [{ executionId: 1 }];

    expect(await snapshot()).toEqual({
      status: 200,
      body: { runningAutoRuns: null, activeExecutions: 1, activeExecutionsDegraded: false },
    });
  });

  test('reports both as unread when both reads fail', async () => {
    countAutoRuns.mockRejectedValue(new Error('db down'));
    ipc.mockRejectedValue(new Error('IPC timeout'));

    expect((await snapshot()).body).toEqual({
      runningAutoRuns: null,
      activeExecutions: null,
      activeExecutionsDegraded: true,
    });
  });
});
