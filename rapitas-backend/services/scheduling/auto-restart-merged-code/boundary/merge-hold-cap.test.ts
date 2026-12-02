/**
 * merge-hold-cap.test
 *
 * The ceiling on a restart held by "auto-merge-in-progress" while a restart wait
 * stops dispatch (task 1662). Imports only modules that predate the fix, so the
 * file fails on assertions (not on load) against the old code.
 */
import { describe, test, expect, mock, beforeEach, afterAll, setSystemTime } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalDataDir = process.env.RAPITAS_DATA_DIR;
const originalHoldMax = process.env.RAPITAS_RESTART_MERGE_HOLD_MAX_MS;
const dataDir = mkdtempSync(join(tmpdir(), 'merge-hold-cap-'));
process.env.RAPITAS_DATA_DIR = dataDir;

let activeExecutions = 0;
let runningExecutions = 0;
let auxChildren = 0;
let deferCount = 0;
let shutdowns = 0;
/** Runs while the evaluation is between its decision and the final re-check. */
let duringPull: () => void = () => {};
/** Answers of isMerging() in call order; the last one repeats. */
let mergingAnswers: boolean[] = [true];
let mergingCalls = 0;

mock.module('../git-io', () => ({
  captureStartupCommit: async () => 'startup123',
  fetchAndCountAhead: async () => 3,
  isWorkingTreeClean: async () => true,
  fastForwardToRemote: async () => {
    duringPull();
    return true;
  },
  listChangedPaths: async () => ['rapitas-backend/services/workflow/workflow-runner.ts'],
}));
mock.module('../settings-store', () => ({
  readAutoRestartEnabled: () => true,
  writeAutoRestartEnabled: () => {},
  readLastRestartAt: () => 0,
  readLatestAutoRestartAt: () => 0,
  readDevRestartLastAt: () => 0,
  writeDevRestartLastAt: () => {},
  writeLastRestartAt: () => {},
  readDeferCount: () => deferCount,
  writeDeferCount: (count: number) => {
    deferCount = count;
  },
}));
mock.module('../dependency-preflight', () => ({
  DEPENDENCY_LOCKFILES: [],
  readPinnedBunVersion: () => '1.3.13',
  checkDependencyToolchain: () => null,
  dependencyGate: async () => null,
}));
mock.module('../../../agents/agent-process-tracker', () => ({
  countLiveTrackedProcesses: () => auxChildren,
}));
mock.module('../../../workflow/auto-merge-watcher', () => ({
  AutoMergeWatcher: {
    getInstance: () => ({
      isMerging: () => {
        const answer = mergingAnswers[Math.min(mergingCalls, mergingAnswers.length - 1)];
        mergingCalls += 1;
        return answer;
      },
    }),
  },
}));
mock.module('../../../system/shutdown-sequence', () => ({
  scheduleShutdownSequence: () => {
    shutdowns += 1;
  },
}));
mock.module('../../../communication/notification-service', () => ({
  createNotification: async () => ({ id: 1 }),
}));
mock.module('../../../../routes/agents/system/agent-system-router', () => ({
  // The queue holds one item that the wait keeps from being dispatched.
  getAgentSystemSnapshot: async () => ({
    isShuttingDown: false,
    activeExecutionsDegraded: false,
    activeExecutions,
    runningExecutions,
    queueDepth: 1,
    dispatchableQueueDepth: 0,
  }),
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../../observability/cycle-event-logger', () => ({
  logCycleEvent: () => {},
  getCycleLogFilePath: () => '/tmp/fake-cycle.ndjson',
  _resetForTests: () => {},
}));
mock.module('../../../../config/database', () => ({
  prisma: { themeAutoRun: { findMany: async () => [{ themeId: 1 }] } },
}));

const { AutoRestartMergedCodeScheduler } = await import('../index');
const { isRestartWaitActive, resetRestartWaitCache } = await import('../restart-wait');
const { writeRestartWaitState } = await import('../restart-wait-store');
const { recordUiRequest, resetUiActivity } = await import('../ui-activity-tracker');

const MINUTE = 60 * 1000;
const LIMIT = 5 * MINUTE;
const BASE = Date.UTC(2026, 10, 30, 10, 0, 0);

let caseNumber = 0;
let t0 = BASE;

function startWait(): void {
  writeRestartWaitState({ phase: 'waiting', waitStartedAt: t0 - MINUTE });
  resetRestartWaitCache();
}

function makeScheduler(): { evaluateBoundaryRestart(): Promise<boolean> } {
  const scheduler = new AutoRestartMergedCodeScheduler();
  (scheduler as unknown as { startupCommit: string }).startupCommit = 'startup123';
  return scheduler;
}

function evaluateAt(
  scheduler: { evaluateBoundaryRestart(): Promise<boolean> },
  offsetMs: number,
): Promise<boolean> {
  setSystemTime(new Date(t0 + offsetMs));
  mergingCalls = 0;
  return scheduler.evaluateBoundaryRestart();
}

beforeEach(() => {
  caseNumber += 1;
  // A distinct wait per case: held state is keyed by the wait it belongs to.
  t0 = BASE + caseNumber * 24 * 60 * MINUTE;
  setSystemTime(new Date(t0));
  writeRestartWaitState({});
  resetRestartWaitCache();
  resetUiActivity();
  delete process.env.RAPITAS_RESTART_MERGE_HOLD_MAX_MS;
  activeExecutions = 0;
  runningExecutions = 0;
  auxChildren = 0;
  deferCount = 0;
  shutdowns = 0;
  mergingAnswers = [true];
  mergingCalls = 0;
  duringPull = () => {};
});

afterAll(() => {
  setSystemTime();
  writeRestartWaitState({});
  resetRestartWaitCache();
  if (originalDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = originalDataDir;
  if (originalHoldMax === undefined) delete process.env.RAPITAS_RESTART_MERGE_HOLD_MAX_MS;
  else process.env.RAPITAS_RESTART_MERGE_HOLD_MAX_MS = originalHoldMax;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('auto-merge hold ceiling during a restart wait', () => {
  test('restarts once the hold reaches the ceiling, not just before it', async () => {
    startWait();
    const scheduler = makeScheduler();
    expect(await evaluateAt(scheduler, 0)).toBe(false);
    expect(await evaluateAt(scheduler, LIMIT - 1)).toBe(false);
    expect(shutdowns).toBe(0);
    expect(await evaluateAt(scheduler, LIMIT)).toBe(true);
    expect(shutdowns).toBe(1);
  });

  test('control: without a reachable ceiling the system stays stuck for an hour', async () => {
    process.env.RAPITAS_RESTART_MERGE_HOLD_MAX_MS = String(7 * 60 * MINUTE);
    startWait();
    const scheduler = makeScheduler();
    await evaluateAt(scheduler, 0);
    expect(await evaluateAt(scheduler, 60 * MINUTE)).toBe(false);
    expect(shutdowns).toBe(0);
    expect(isRestartWaitActive()).toBe(true);
  });

  test.each(['0', '-1', 'abc'])('invalid ceiling %p falls back to 5 minutes', async (raw) => {
    process.env.RAPITAS_RESTART_MERGE_HOLD_MAX_MS = raw;
    startWait();
    const scheduler = makeScheduler();
    await evaluateAt(scheduler, 0);
    expect(await evaluateAt(scheduler, LIMIT - 1)).toBe(false);
    expect(await evaluateAt(scheduler, LIMIT)).toBe(true);
  });

  test.each([
    ['in-process executions', () => (activeExecutions = 1)],
    ['running DB executions', () => (runningExecutions = 1)],
    ['auxiliary CLI children', () => (auxChildren = 1)],
  ])('keeps draining while there are %s', async (_name, arrange) => {
    arrange();
    startWait();
    const scheduler = makeScheduler();
    await evaluateAt(scheduler, 0);
    expect(await evaluateAt(scheduler, 60 * MINUTE)).toBe(false);
    expect(shutdowns).toBe(0);
    // Dispatch stays stopped: the wait is what dequeue asks about.
    expect(isRestartWaitActive()).toBe(true);
  });

  test('work appearing midway restarts the measurement', async () => {
    startWait();
    const scheduler = makeScheduler();
    await evaluateAt(scheduler, 0);
    activeExecutions = 1;
    await evaluateAt(scheduler, 4 * MINUTE);
    activeExecutions = 0;
    expect(await evaluateAt(scheduler, LIMIT)).toBe(false);
    expect(await evaluateAt(scheduler, 2 * LIMIT - 1)).toBe(false);
    expect(await evaluateAt(scheduler, 2 * LIMIT)).toBe(true);
  });

  test('a momentary gap in merging does not restart the measurement', async () => {
    startWait();
    const scheduler = makeScheduler();
    await evaluateAt(scheduler, 0);
    // Merging only at the final re-check this time.
    mergingAnswers = [false, true];
    expect(await evaluateAt(scheduler, 2 * MINUTE)).toBe(false);
    mergingAnswers = [true];
    expect(await evaluateAt(scheduler, LIMIT)).toBe(true);
  });

  test('merging seen only at the final re-check still reaches the ceiling', async () => {
    startWait();
    const scheduler = makeScheduler();
    mergingAnswers = [false, true];
    expect(await evaluateAt(scheduler, 0)).toBe(false);
    expect(await evaluateAt(scheduler, LIMIT - 1)).toBe(false);
    expect(await evaluateAt(scheduler, LIMIT)).toBe(true);
    expect(shutdowns).toBe(1);
  });

  test('without a restart wait the merge keeps holding the restart', async () => {
    const scheduler = makeScheduler();
    await evaluateAt(scheduler, 0);
    expect(await evaluateAt(scheduler, 60 * MINUTE)).toBe(false);
    expect(shutdowns).toBe(0);
  });

  test('a replaced wait does not inherit the previous hold', async () => {
    startWait();
    const scheduler = makeScheduler();
    await evaluateAt(scheduler, 0);
    writeRestartWaitState({ phase: 'waiting', waitStartedAt: t0 + MINUTE });
    resetRestartWaitCache();
    expect(await evaluateAt(scheduler, LIMIT)).toBe(false);
    expect(await evaluateAt(scheduler, 2 * LIMIT)).toBe(true);
  });

  test('UI deferrals still apply past the ceiling, up to their own limit', async () => {
    startWait();
    const scheduler = makeScheduler();
    await evaluateAt(scheduler, 0);
    for (let i = 0; i < 5; i += 1) {
      setSystemTime(new Date(t0 + LIMIT + i * 1000));
      recordUiRequest(Date.now());
      expect(await evaluateAt(scheduler, LIMIT + i * 1000)).toBe(false);
    }
    expect(deferCount).toBe(5);
    setSystemTime(new Date(t0 + LIMIT + 6000));
    recordUiRequest(Date.now());
    expect(await evaluateAt(scheduler, LIMIT + 6000)).toBe(true);
    expect(shutdowns).toBe(1);
  });

  test('a wait ending mid-evaluation exempts nothing at the final re-check', async () => {
    startWait();
    const scheduler = makeScheduler();
    await evaluateAt(scheduler, 0);
    duringPull = () => {
      writeRestartWaitState({});
      resetRestartWaitCache();
    };
    expect(await evaluateAt(scheduler, LIMIT)).toBe(false);
    expect(shutdowns).toBe(0);
  });

  test('two overlapping evaluations at the ceiling restart only once', async () => {
    startWait();
    const scheduler = makeScheduler();
    await evaluateAt(scheduler, 0);
    setSystemTime(new Date(t0 + LIMIT));
    const results = await Promise.all([
      scheduler.evaluateBoundaryRestart(),
      scheduler.evaluateBoundaryRestart(),
    ]);
    expect(results).toEqual([true, false]);
    expect(shutdowns).toBe(1);
  });
});
