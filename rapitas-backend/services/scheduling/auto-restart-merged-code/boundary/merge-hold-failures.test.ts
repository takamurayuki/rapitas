/**
 * merge-hold-failures.test
 *
 * A restart that fails past the merge-hold ceiling must not fire, and must
 * leave the reason readable for the queue-stall record (task 1662).
 */
import { describe, test, expect, mock, beforeEach, afterAll, setSystemTime } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalDataDir = process.env.RAPITAS_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), 'merge-hold-failures-'));
process.env.RAPITAS_DATA_DIR = dataDir;

let clean = true;
let depBlocked = false;
let ffOk = true;
let snapshotDegradedAfterPull = false;
let pulled = false;
let shutdowns = 0;

mock.module('../git-io', () => ({
  captureStartupCommit: async () => 'startup123',
  fetchAndCountAhead: async () => 1,
  isWorkingTreeClean: async () => clean,
  fastForwardToRemote: async () => {
    pulled = true;
    return ffOk;
  },
  listChangedPaths: async () => [],
}));
mock.module('../settings-store', () => ({
  readAutoRestartEnabled: () => true,
  writeAutoRestartEnabled: () => {},
  readLastRestartAt: () => 0,
  readLatestAutoRestartAt: () => 0,
  readDevRestartLastAt: () => 0,
  writeDevRestartLastAt: () => {},
  writeLastRestartAt: () => {},
  readDeferCount: () => 0,
  writeDeferCount: () => {},
}));
mock.module('../dependency-preflight', () => ({
  DEPENDENCY_LOCKFILES: [],
  readPinnedBunVersion: () => '1.3.13',
  checkDependencyToolchain: () => null,
  dependencyGate: async () => (depBlocked ? 'dependency-toolchain-mismatch' : null),
}));
mock.module('../../../agents/agent-process-tracker', () => ({
  countLiveTrackedProcesses: () => 0,
}));
mock.module('../../../workflow/auto-merge-watcher', () => ({
  AutoMergeWatcher: { getInstance: () => ({ isMerging: () => true }) },
}));
mock.module('../../../system/shutdown-sequence', () => ({
  isShutdownScheduled: () => false,
  scheduleShutdownSequence: () => {
    shutdowns += 1;
  },
}));
mock.module('../../../communication/notification-service', () => ({
  createNotification: async () => ({ id: 1 }),
}));
mock.module('../../../../routes/agents/system/agent-system-router', () => ({
  getAgentSystemSnapshot: async () => ({
    isShuttingDown: false,
    activeExecutionsDegraded: pulled && snapshotDegradedAfterPull,
    activeExecutions: 0,
    runningExecutions: 0,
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

const { AutoRestartMergedCodeScheduler } = await import('../index');
const { resetRestartWaitCache } = await import('../restart-wait');
const { writeRestartWaitState } = await import('../restart-wait-store');
const { describeRestartHold } = await import('./restart-hold-state');
const { resetUiActivity } = await import('../ui-activity-tracker');

const MINUTE = 60 * 1000;
const LIMIT = 5 * MINUTE;
let caseNumber = 0;
let t0 = 0;

beforeEach(() => {
  caseNumber += 1;
  t0 = Date.UTC(2026, 10, 30) + caseNumber * 24 * 60 * MINUTE;
  writeRestartWaitState({ phase: 'waiting', waitStartedAt: t0 - MINUTE });
  resetRestartWaitCache();
  resetUiActivity();
  clean = true;
  depBlocked = false;
  ffOk = true;
  snapshotDegradedAfterPull = false;
  pulled = false;
  shutdowns = 0;
});

afterAll(() => {
  setSystemTime();
  writeRestartWaitState({});
  resetRestartWaitCache();
  if (originalDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = originalDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('failures past the merge-hold ceiling', () => {
  test.each([
    ['working-tree-dirty', () => (clean = false)],
    ['dependency-blocked', () => (depBlocked = true)],
    ['fast-forward-failed', () => (ffOk = false)],
    ['snapshot-degraded', () => (snapshotDegradedAfterPull = true)],
  ])('records %s and does not restart', async (reason, arrange) => {
    const scheduler = new AutoRestartMergedCodeScheduler();
    (scheduler as unknown as { startupCommit: string }).startupCommit = 'startup123';
    setSystemTime(new Date(t0));
    expect(await scheduler.evaluateBoundaryRestart()).toBe(false);
    expect(describeRestartHold(t0)?.waitReason).toBe('auto-merge-in-progress');

    arrange();
    pulled = false;
    setSystemTime(new Date(t0 + LIMIT));
    expect(await scheduler.evaluateBoundaryRestart()).toBe(false);
    expect(shutdowns).toBe(0);
    expect(describeRestartHold(t0 + LIMIT)?.waitReason).toBe(reason);
  });
});
