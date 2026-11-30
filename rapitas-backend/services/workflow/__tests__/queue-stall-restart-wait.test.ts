/**
 * queue-stall-restart-wait.test
 *
 * A queue held by a restart wait must be recorded as such, with the wait's
 * reason and age (task 1662), instead of "the runner is not dispatching".
 */
import { describe, test, expect, mock, beforeEach, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QUEUE_STARVATION_THRESHOLD_MS } from '../queue-stall-policy';

const originalDataDir = process.env.RAPITAS_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), 'queue-stall-restart-wait-'));
process.env.RAPITAS_DATA_DIR = dataDir;

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let runnerProcessing = true;
const startProcessingMock = mock(() => {});
const notifyQueueStarvationMock = mock((..._args: unknown[]) => Promise.resolve());
const notifyStalledMock = mock((..._args: unknown[]) => Promise.resolve());
const cycleEvents: Record<string, unknown>[] = [];

mock.module('../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../../config/database', () => ({
  prisma: {
    workflowQueueItem: {
      count: async (args: { where: { status: string } }) =>
        args.where.status === 'running' ? 0 : 1,
      findMany: async () => [],
      findFirst: async () => ({ taskId: 1577 }),
    },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../task/task-resolver', () => ({ resolveTaskWorkflowState: async () => null }));
mock.module('../workflow-queue', () => ({ isTaskTerminalForQueue: () => false }));
mock.module('../workflow-runner', () => ({
  WorkflowRunner: {
    getInstance: () => ({
      startProcessing: startProcessingMock,
      isProcessing: () => runnerProcessing,
      releaseQueueItem: () => true,
    }),
  },
}));
mock.module('../auto-run/auto-run-selection', () => ({ hasLiveExecution: async () => false }));
mock.module('../auto-run/auto-run-notifications', () => ({
  notifyStallReleased: async () => {},
  notifyQueueStarvation: notifyQueueStarvationMock,
  notifyQueueStalledRunnerAlive: notifyStalledMock,
}));
mock.module('../../observability', () => ({
  logCycleEvent: (evt: string, fields: Record<string, unknown>) =>
    cycleEvents.push({ evt, ...fields }),
  getCycleLogFilePath: () => '/tmp/cycle.ndjson',
}));

const { detectQueueStarvation, resetQueueStarvationTracker } =
  await import('../workflow-reconciler-queue-stall');
const { resetRestartWaitCache } =
  await import('../../scheduling/auto-restart-merged-code/restart-wait');
const { writeRestartWaitState } =
  await import('../../scheduling/auto-restart-merged-code/restart-wait-store');

// Loaded softly so that, against code without the module, the assertions fail
// rather than the file failing to load.
let noteHold: (reason: string, now: number) => void = () => {};
try {
  const holdPath = '../../scheduling/auto-restart-merged-code/boundary/restart-hold-state';
  noteHold = (await import(holdPath)).noteRestartHold;
} catch {
  // Module absent: no reason can be recorded.
}

const MINUTE = 60 * 1000;
let caseNumber = 0;
let now = 0;

function startWait(startedAt: number): void {
  writeRestartWaitState({ phase: 'waiting', waitStartedAt: startedAt });
  resetRestartWaitCache();
}

/** First observation, then one past the starvation threshold. */
async function starve(): Promise<void> {
  await detectQueueStarvation(now);
  now += QUEUE_STARVATION_THRESHOLD_MS;
  await detectQueueStarvation(now);
}

beforeEach(() => {
  caseNumber += 1;
  now = Date.UTC(2026, 10, 30) + caseNumber * 24 * 60 * MINUTE;
  runnerProcessing = true;
  cycleEvents.length = 0;
  startProcessingMock.mockClear();
  notifyQueueStarvationMock.mockClear();
  notifyStalledMock.mockClear();
  writeRestartWaitState({});
  resetRestartWaitCache();
  resetQueueStarvationTracker();
});

afterAll(() => {
  writeRestartWaitState({});
  resetRestartWaitCache();
  if (originalDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = originalDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('detectQueueStarvation during a restart wait', () => {
  test('records the wait, its reason and its age, and notifies with them', async () => {
    startWait(now - 10 * MINUTE);
    noteHold('auto-merge-in-progress', now);
    await starve();

    const restartWaitMs = 10 * MINUTE + QUEUE_STARVATION_THRESHOLD_MS;
    expect(cycleEvents).toEqual([
      expect.objectContaining({
        evt: 'queue.starvation_detected',
        task: 1577,
        cause: 'restart_wait',
        waitReason: 'auto-merge-in-progress',
        restartWaitMs,
        queued: 1,
      }),
    ]);
    expect(notifyStalledMock).toHaveBeenCalledWith(1577, expect.any(Number), {
      waitReason: 'auto-merge-in-progress',
      restartWaitMinutes: Math.round(restartWaitMs / MINUTE),
    });
  });

  test('reports not_evaluated when no evaluation has recorded a reason', async () => {
    startWait(now - MINUTE);
    await starve();
    expect(cycleEvents[0]).toMatchObject({ cause: 'restart_wait', waitReason: 'not_evaluated' });
  });

  test('records once per reason and again when the reason changes', async () => {
    startWait(now - MINUTE);
    noteHold('active-executions', now);
    await starve();
    await detectQueueStarvation(now + MINUTE);
    await detectQueueStarvation(now + 2 * MINUTE);
    expect(cycleEvents).toHaveLength(1);

    noteHold('auto-merge-in-progress', now + 3 * MINUTE);
    await detectQueueStarvation(now + 3 * MINUTE);
    await detectQueueStarvation(now + 4 * MINUTE);
    expect(cycleEvents.map((e) => e.waitReason)).toEqual([
      'active-executions',
      'auto-merge-in-progress',
    ]);
  });

  test('a stopped runner is still kicked, but the cause stays the restart wait', async () => {
    runnerProcessing = false;
    startWait(now - MINUTE);
    await starve();
    expect(startProcessingMock).toHaveBeenCalledTimes(1);
    expect(cycleEvents[0]).toMatchObject({ cause: 'restart_wait' });
    expect(notifyQueueStarvationMock).not.toHaveBeenCalled();
  });

  test('records the runner stall once the wait has ended', async () => {
    startWait(now - MINUTE);
    await starve();
    writeRestartWaitState({});
    resetRestartWaitCache();
    await detectQueueStarvation(now + MINUTE);
    expect(cycleEvents.map((e) => e.cause)).toEqual([
      'restart_wait',
      'runner_alive_not_dispatching',
    ]);
  });

  test.each([
    ['no wait', null],
    ['an expired wait', -7 * 60 * MINUTE],
    ['a wait dated in the future', 60 * MINUTE],
  ])('keeps the previous cause and two-argument notice with %s', async (_name, offset) => {
    if (offset !== null) startWait(now + offset);
    await starve();
    expect(cycleEvents[0]).toMatchObject({ cause: 'runner_alive_not_dispatching' });
    expect(notifyStalledMock.mock.calls[0]).toHaveLength(2);
  });
});
