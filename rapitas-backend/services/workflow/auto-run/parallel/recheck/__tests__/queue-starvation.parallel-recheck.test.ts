/**
 * queue-starvation.parallel-recheck.test
 *
 * Task 1592: a queued item held at the pre-implementer re-check is not work the
 * runner can dispatch. Runs the real waiter weighing through
 * detectQueueStarvation so the assertion reaches the notification itself.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { QUEUE_STARVATION_THRESHOLD_MS } from '../../../../queue-stall-policy';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let queuedTaskIds: number[] = [];
const isProcessingMock = mock(() => false);
const startProcessingMock = mock(() => {});
const notifyStarvationMock = mock(() => Promise.resolve());
const notifyRunnerAliveMock = mock(() => Promise.resolve());

mock.module('../../../../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../../../../../config/database', () => ({
  prisma: {
    agentExecution: { findFirst: async () => null },
    workflowQueueItem: {
      count: async (args: { where: { status: string } }) =>
        args.where.status === 'queued' ? queuedTaskIds.length : 0,
      findMany: async () => queuedTaskIds.map((taskId) => ({ taskId })),
      findFirst: async () => ({ taskId: queuedTaskIds[0] }),
    },
    task: {
      findMany: async () =>
        queuedTaskIds.map((id) => ({
          id,
          status: 'in-progress',
          workflowStatus: 'plan_approved',
          haltReason: null,
        })),
    },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../../../../task/task-resolver', () => ({
  resolveTaskWorkflowState: () => Promise.resolve(null),
}));
mock.module('../../../../workflow-queue', () => ({
  isTaskTerminalForQueue: () => false,
}));
mock.module('../../../../workflow-runner', () => ({
  WorkflowRunner: {
    getInstance: () => ({
      startProcessing: startProcessingMock,
      isProcessing: isProcessingMock,
      releaseQueueItem: () => true,
    }),
  },
}));
mock.module('../../../auto-run-selection', () => ({
  hasLiveExecution: () => Promise.resolve(false),
}));
mock.module('../../../auto-run-notifications', () => ({
  notifyStallReleased: () => Promise.resolve(),
  notifyQueueStarvation: notifyStarvationMock,
  notifyQueueStalledRunnerAlive: notifyRunnerAliveMock,
}));
mock.module('../../../../../observability', () => ({
  logCycleEvent: () => {},
  getCycleLogFilePath: () => '/tmp/cycle.ndjson',
}));

const { resolveQueuedWaiters } = await import('../../../../queue-starvation-waiters');
const { detectQueueStarvation, resetQueueStarvationTracker } =
  await import('../../../../workflow-reconciler-queue-stall');
const { setRecheckHold, resetRecheckHoldState } = await import('../recheck-state');

/** Past the freshness window; hold ages are measured against the real clock. */
const STALE_AGE_MS = 3 * 60 * 1000 + 1_000;

/** Two passes spanning the threshold; returns the second pass's result. */
async function runPastThreshold(): Promise<number> {
  const start = Date.now();
  await detectQueueStarvation(start);
  return detectQueueStarvation(start + QUEUE_STARVATION_THRESHOLD_MS + 1_000);
}

beforeEach(() => {
  queuedTaskIds = [1200];
  isProcessingMock.mockReset().mockReturnValue(false);
  startProcessingMock.mockClear();
  notifyStarvationMock.mockClear();
  notifyRunnerAliveMock.mockClear();
  resetRecheckHoldState();
  resetQueueStarvationTracker();
});

describe('resolveQueuedWaiters — parallel re-check hold', () => {
  test('免除つきで保留中の項目は発行可能に数えない', async () => {
    setRecheckHold(1200, true, Date.now());
    expect(await resolveQueuedWaiters(1)).toEqual({ working: false, dispatchable: 0 });
  });

  test('免除なしの保留は数える', async () => {
    setRecheckHold(1200, false, Date.now());
    expect(await resolveQueuedWaiters(1)).toEqual({ working: false, dispatchable: 1 });
  });

  test('評価が古い免除つき保留は数える', async () => {
    setRecheckHold(1200, true, Date.now() - STALE_AGE_MS);
    expect(await resolveQueuedWaiters(1)).toEqual({ working: false, dispatchable: 1 });
  });

  test('保留と通常の待ちが混在するときは通常の分だけ数える', async () => {
    queuedTaskIds = [1200, 1201];
    setRecheckHold(1200, true, Date.now());
    expect(await resolveQueuedWaiters(2)).toEqual({ working: false, dispatchable: 1 });
  });

  test('待ちが0件なら呼び出し側の件数をそのまま返す', async () => {
    queuedTaskIds = [];
    expect(await resolveQueuedWaiters(0)).toEqual({ working: false, dispatchable: 0 });
  });
});

describe('detectQueueStarvation — parallel re-check hold', () => {
  test('免除つき保留だけが待つとき、通知も再始動もしない', async () => {
    setRecheckHold(1200, true, Date.now());

    expect(await runPastThreshold()).toBe(0);
    expect(notifyStarvationMock).not.toHaveBeenCalled();
    expect(notifyRunnerAliveMock).not.toHaveBeenCalled();
    expect(startProcessingMock).not.toHaveBeenCalled();
  });

  test('runner 稼働中でも、免除つき保留だけなら滞留通知を出さない', async () => {
    isProcessingMock.mockReturnValue(true);
    setRecheckHold(1200, true, Date.now());

    expect(await runPastThreshold()).toBe(0);
    expect(notifyRunnerAliveMock).not.toHaveBeenCalled();
  });

  test('保留がなければ従来どおり通知する（runner 停止中）', async () => {
    expect(await runPastThreshold()).toBe(1);
    expect(notifyStarvationMock).toHaveBeenCalledTimes(1);
  });

  test('保留がなければ従来どおり通知する（runner 稼働中）', async () => {
    isProcessingMock.mockReturnValue(true);

    expect(await runPastThreshold()).toBe(1);
    expect(notifyRunnerAliveMock).toHaveBeenCalledTimes(1);
  });
});
