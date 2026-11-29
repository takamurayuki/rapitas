/**
 * zero-progress.parallel-recheck.test
 *
 * Task 1592: a current task held at the pre-implementer re-check runs no
 * execution on purpose, so the zero-progress detector must stay quiet — but
 * only while the hold is exempt AND the gate evaluated it recently.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { ZERO_PROGRESS_THRESHOLD_MS } from '../../../../queue-stall-policy';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const notifyMock = mock(() => Promise.resolve());
const logCycleEventMock = mock((_event: string, _fields: unknown) => {});

mock.module('../../../../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../../../../../config/database', () => ({
  prisma: {
    agentExecution: { count: async () => 0, findFirst: async () => null },
    task: {
      findUnique: async () => ({ status: 'in-progress', workflowStatus: 'plan_approved' }),
    },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../../theme-auto-run-service', () => ({
  findByStatuses: () => Promise.resolve([{ themeId: 1, currentTaskId: 1200, status: 'running' }]),
}));
mock.module('../../../queue-wait-exemption', () => ({
  liveOrQueuedBehind: () => Promise.resolve(false),
}));
mock.module('../../../auto-run-notifications', () => ({
  notifyZeroProgressWhileRunning: notifyMock,
}));
mock.module('../../../../../observability', () => ({
  logCycleEvent: logCycleEventMock,
  getCycleLogFilePath: () => '/tmp/cycle.ndjson',
}));

const { detectZeroProgressWhileRunning, resetZeroProgressTracker } =
  await import('../../../../workflow-reconciler-zero-progress');
const { setRecheckHold, clearRecheckHold, resetRecheckHoldState } =
  await import('../recheck-state');

const NOW = 1_800_000_000_000;
const LATER = NOW + ZERO_PROGRESS_THRESHOLD_MS + 1_000;
const FRESH_MS = 3 * 60 * 1000;

/** Arms the episode, then runs the pass that is past the threshold. */
async function runPastThreshold(): Promise<number> {
  await detectZeroProgressWhileRunning(NOW);
  return detectZeroProgressWhileRunning(LATER);
}

beforeEach(() => {
  notifyMock.mockClear();
  logCycleEventMock.mockClear();
  resetZeroProgressTracker();
  resetRecheckHoldState();
});

describe('detectZeroProgressWhileRunning — parallel re-check hold', () => {
  test('免除つきで直近に評価された保留は通知せず静かなイベントに落とす', async () => {
    setRecheckHold(1200, true, NOW); // 保留開始は古くてもよい
    setRecheckHold(1200, true, LATER - 10_000);

    expect(await runPastThreshold()).toBe(0);
    expect(notifyMock).not.toHaveBeenCalled();
    expect(logCycleEventMock).toHaveBeenCalledWith(
      'theme.waiting_for_parallel_recheck',
      expect.objectContaining({
        theme: 1,
        task: 1200,
        ok: true,
        cause: 'parallel_recheck_hold_active',
        waitedMinutes: Math.round((LATER - NOW) / 60000),
      }),
    );
  });

  test('評価からちょうど3分の記録はまだ保留中として扱う', async () => {
    setRecheckHold(1200, true, LATER - FRESH_MS);

    expect(await runPastThreshold()).toBe(0);
    expect(notifyMock).not.toHaveBeenCalled();
  });

  test('評価が3分より古い免除つき保留は従来どおり通知する', async () => {
    setRecheckHold(1200, true, LATER - FRESH_MS - 1);

    expect(await runPastThreshold()).toBe(1);
    expect(notifyMock).toHaveBeenCalledTimes(1);
  });

  test('免除なしの保留は従来どおり通知する', async () => {
    setRecheckHold(1200, false, LATER);

    expect(await runPastThreshold()).toBe(1);
    expect(notifyMock).toHaveBeenCalledTimes(1);
  });

  test('保留のないタスク（別タスクだけが保留中）は従来どおり通知する', async () => {
    setRecheckHold(9999, true, LATER);

    expect(await runPastThreshold()).toBe(1);
    expect(notifyMock).toHaveBeenCalledTimes(1);
  });

  test('保留が解けた直後は通知せず、起点からしきい値が過ぎたら通知する', async () => {
    setRecheckHold(1200, true, LATER);
    expect(await runPastThreshold()).toBe(0);
    clearRecheckHold(1200);

    expect(await detectZeroProgressWhileRunning(LATER + 1_000)).toBe(0);
    expect(notifyMock).not.toHaveBeenCalled();
    expect(await detectZeroProgressWhileRunning(LATER + ZERO_PROGRESS_THRESHOLD_MS + 1_000)).toBe(
      1,
    );
    expect(notifyMock).toHaveBeenCalledTimes(1);
  });
});
