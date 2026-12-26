/**
 * ui-release.test
 *
 * A restart deferred for UI use releases dispatch for a bounded time, returns to
 * draining when the UI goes quiet, and seals the release right before the
 * restart fires (task 1685). Statically imports only modules that predate the
 * fix, so the file fails on assertions (not on load) against the old code.
 */
import { describe, test, expect, mock, beforeEach, afterAll, setSystemTime } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalDataDir = process.env.RAPITAS_DATA_DIR;
const ENV_KEYS = [
  'RAPITAS_RESTART_UI_HOLD_MAX_MS',
  'RAPITAS_RESTART_UI_QUIET_MS',
  'RAPITAS_RESTART_MAX_DEFERRALS',
  'RAPITAS_RESTART_MERGE_HOLD_MAX_MS',
] as const;
const originalEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
const dataDir = mkdtempSync(join(tmpdir(), 'ui-release-'));
process.env.RAPITAS_DATA_DIR = dataDir;

let activeExecutions = 0;
let deferCount = 0;
let shutdowns = 0;
let merging = false;
let duringPull: () => boolean = () => true;
let onNotify: () => Promise<void> = async () => {};
const cycleEvents: Array<{ evt: string; fields: Record<string, unknown> }> = [];

mock.module('../git-io', () => ({
  captureStartupCommit: async () => 'startup123',
  fetchAndCountAhead: async () => 3,
  isWorkingTreeClean: async () => true,
  fastForwardToRemote: async () => duringPull(),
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
  countLiveTrackedProcesses: () => 0,
}));
mock.module('../../../workflow/auto-merge-watcher', () => ({
  AutoMergeWatcher: { getInstance: () => ({ isMerging: () => merging }) },
}));
mock.module('../../../system/shutdown-sequence', () => ({
  isShutdownScheduled: () => false,
  scheduleShutdownSequence: () => {
    shutdowns += 1;
  },
}));
mock.module('../../../communication/notification-service', () => ({
  createNotification: async () => {
    await onNotify();
    return { id: 1 };
  },
}));
mock.module('../../../../routes/agents/system/agent-system-router', () => ({
  getAgentSystemSnapshot: async () => ({
    isShuttingDown: false,
    activeExecutionsDegraded: false,
    activeExecutions,
    runningExecutions: 0,
    queueDepth: 1,
    dispatchableQueueDepth: 0,
  }),
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../../observability/cycle-event-logger', () => ({
  logCycleEvent: (evt: string, fields: Record<string, unknown>) => {
    cycleEvents.push({ evt, fields });
  },
  getCycleLogFilePath: () => '/tmp/fake-cycle.ndjson',
  _resetForTests: () => {},
}));
mock.module('../../../../config/database', () => ({
  prisma: { themeAutoRun: { findMany: async () => [{ themeId: 1 }] } },
}));

const { AutoRestartMergedCodeScheduler } = await import('../index');
const { resetRestartWaitCache } = await import('../restart-wait');
const { writeRestartWaitState } = await import('../restart-wait-store');
const { recordUiRequest, resetUiActivity } = await import('../ui-activity-tracker');
const { guardedStart } = await import('../guarded-start');
const holdState = await import('./restart-hold-state');

const MINUTE = 60 * 1000;
const BASE = Date.UTC(2026, 11, 2, 10, 0, 0);
let caseNumber = 0;
let t0 = BASE;
let scheduler = new AutoRestartMergedCodeScheduler();

function startWait(): void {
  writeRestartWaitState({ phase: 'waiting', waitStartedAt: t0 - MINUTE });
  resetRestartWaitCache();
}

function at(offsetMs: number): void {
  setSystemTime(new Date(t0 + offsetMs));
}

/** Evaluate at the offset; `ui` records a user operation at the same moment. */
function evaluateAt(offsetMs: number, ui = false): Promise<boolean> {
  at(offsetMs);
  if (ui) recordUiRequest(Date.now());
  return scheduler.evaluateBoundaryRestart();
}

const admission = () =>
  guardedStart(
    async () => 'start',
    async () => 'waiting',
  );

beforeEach(() => {
  caseNumber += 1;
  // A distinct wait per case: held state is keyed by the wait it belongs to.
  t0 = BASE + caseNumber * 24 * 60 * MINUTE;
  at(0);
  writeRestartWaitState({});
  resetRestartWaitCache();
  resetUiActivity();
  for (const key of ENV_KEYS) delete process.env[key];
  activeExecutions = 0;
  deferCount = 0;
  shutdowns = 0;
  merging = false;
  duringPull = () => true;
  onNotify = async () => {};
  cycleEvents.length = 0;
  scheduler = new AutoRestartMergedCodeScheduler();
  (scheduler as unknown as { startupCommit: string }).startupCommit = 'startup123';
});

afterAll(() => {
  setSystemTime();
  writeRestartWaitState({});
  resetRestartWaitCache();
  resetUiActivity();
  if (originalDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = originalDataDir;
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dataDir, { recursive: true, force: true });
});

describe('UI release during a restart wait', () => {
  test('R1: released while the UI is in use, drains and restarts once it is quiet', async () => {
    startWait();
    expect(await evaluateAt(0, true)).toBe(false);
    expect(holdState.describeRestartHold(Date.now())).toBeNull();
    expect(await admission()).toBe('start');

    // Work started during the release: the evaluation stops at that gate.
    activeExecutions = 1;
    expect(await evaluateAt(MINUTE, true)).toBe(false);
    expect(holdState.describeRestartHold(Date.now())).toBeNull();

    at(4 * MINUTE);
    expect(holdState.describeRestartHold(Date.now())?.waitReason).toBe('active-executions');
    expect(await admission()).toBe('waiting');
    expect(await evaluateAt(4 * MINUTE)).toBe(false);
    expect(shutdowns).toBe(0);

    activeExecutions = 0;
    expect(await evaluateAt(5 * MINUTE)).toBe(true);
    expect(shutdowns).toBe(1);
  });

  test('R1: the deferral is written to the cycle log once, with the release flag', async () => {
    startWait();
    await evaluateAt(0, true);
    await evaluateAt(1000, true);
    const waiting = cycleEvents.filter((e) => e.evt === 'restart.waiting');
    expect(waiting).toHaveLength(1);
    expect(waiting[0].fields).toMatchObject({
      cause: 'ui-active-deferred',
      aheadCount: 3,
      deferCount: 0,
      dispatchReleased: true,
    });
  });

  test('R2: no deferral is counted for 30 minutes, then five, then forced', async () => {
    startWait();
    deferCount = 4; // accumulated before the wait
    for (let minute = 0; minute < 30; minute += 1) {
      expect(await evaluateAt(minute * MINUTE, true)).toBe(false);
      expect(deferCount).toBe(0);
    }
    expect(await evaluateAt(30 * MINUTE - 1, true)).toBe(false);
    expect(deferCount).toBe(0);
    for (let i = 0; i < 5; i += 1) {
      expect(await evaluateAt(30 * MINUTE + i * 1000, true)).toBe(false);
      expect(deferCount).toBe(i + 1);
      expect(await admission()).toBe('waiting');
    }
    expect(await evaluateAt(30 * MINUTE + 5000, true)).toBe(true);
    expect(shutdowns).toBe(1);
  });

  test('R2: after the merge ceiling the 30 minutes start at the first UI deferral', async () => {
    startWait();
    merging = true;
    await evaluateAt(0, true);
    expect(await admission()).toBe('waiting');
    await evaluateAt(5 * MINUTE, true);
    expect(await admission()).toBe('start');
    expect(deferCount).toBe(0);
    await evaluateAt(35 * MINUTE, true);
    expect(deferCount).toBe(1);
  });

  test('R2: a deferral ceiling of 0 still restarts at once', async () => {
    process.env.RAPITAS_RESTART_MAX_DEFERRALS = '0';
    startWait();
    expect(await evaluateAt(0, true)).toBe(true);
    expect(shutdowns).toBe(1);
  });

  test('R2: outside a restart wait deferrals count as before', async () => {
    await evaluateAt(0, true);
    expect(deferCount).toBe(1);
    expect(await admission()).toBe('start');
  });

  test('R3: a UI request during the pull does not reopen dispatch before shutdown', async () => {
    startWait();
    await evaluateAt(0, true);
    duringPull = () => {
      recordUiRequest(Date.now());
      return true;
    };
    let atNotify = '';
    onNotify = async () => {
      atNotify = await admission();
    };
    expect(await evaluateAt(4 * MINUTE)).toBe(true);
    expect(atNotify).toBe('waiting');
    expect(await admission()).toBe('waiting');
  });

  test.each([
    ['a failed fast-forward', () => false],
    [
      'a thrown error',
      (): boolean => {
        throw new Error('pull failed');
      },
    ],
  ])('R4: %s lifts the seal', async (_name, outcome) => {
    startWait();
    await evaluateAt(0, true);
    duringPull = () => {
      recordUiRequest(Date.now());
      return outcome();
    };
    const result = await evaluateAt(4 * MINUTE).catch(() => 'threw');
    expect(result).not.toBe(true);
    expect(shutdowns).toBe(0);
    expect(await admission()).toBe('start');
  });

  test('R5: the immediate poller restart also refuses new work before shutdown', async () => {
    startWait();
    await evaluateAt(0, true);
    let atNotify = '';
    onNotify = async () => {
      recordUiRequest(Date.now()); // an operation arriving mid-restart
      atNotify = await admission();
    };
    expect(await scheduler.runOnce()).toBe(true);
    expect(atNotify).toBe('waiting');
  });
});
