/**
 * index.test (AutoRestartMergedCodeScheduler)
 *
 * Drives runOnce() / evaluateBoundaryRestart() with every dependency mocked: call
 * order, each early-exit gate (incl. the shared 60-min floor), wait/defer/forced.
 */
import { describe, test, expect, mock, beforeEach, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The restart wait keeps its state in RAPITAS_DATA_DIR; keep it out of the real ~/.rapitas.
const originalDataDir = process.env.RAPITAS_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), 'auto-restart-index-'));
process.env.RAPITAS_DATA_DIR = dataDir;
afterAll(() => {
  if (originalDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = originalDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const callOrder: string[] = [];

// ── Swappable behaviours ─────────────────────────────────────────────────────
let enabled = true;
let aheadCount: number | null = 3;
// Machinery path by default so the legacy success-path expectations still fire.
let changedPaths: string[] = ['rapitas-backend/services/workflow/workflow-runner.ts'];
let clean = true;
let ffOk = true;
let snapshots: Array<{
  activeExecutionsDegraded?: boolean;
  isShuttingDown: boolean;
  activeExecutions: number;
  runningExecutions: number;
  queueDepth: number;
  dispatchableQueueDepth?: number;
}> = [];
let snapshotIndex = 0;
let lastRestartAt = 0;
let deferCount = 0;
let auxChildren = 0;
let isMergingFlag = false;
let notificationFails = false;
let depBlocker: 'dependency-toolchain-mismatch' | null = null;

const idleSnapshot = {
  isShuttingDown: false,
  activeExecutions: 0,
  runningExecutions: 0,
  queueDepth: 0,
};

// ── Module mocks (before importing the scheduler) ────────────────────────────
mock.module('./git-io', () => ({
  captureStartupCommit: () => {
    callOrder.push('captureStartupCommit');
    return Promise.resolve('startup123');
  },
  fetchAndCountAhead: (startupCommit: string, branch: string) => {
    callOrder.push(`fetchAndCountAhead:${startupCommit}:${branch}`);
    return Promise.resolve(aheadCount);
  },
  isWorkingTreeClean: () => {
    callOrder.push('isWorkingTreeClean');
    return Promise.resolve(clean);
  },
  fastForwardToRemote: (branch: string) => {
    callOrder.push(`fastForwardToRemote:${branch}`);
    return Promise.resolve(ffOk);
  },
  listChangedPaths: (startupCommit: string, branch: string) => {
    callOrder.push(`listChangedPaths:${startupCommit}:${branch}`);
    return Promise.resolve(changedPaths);
  },
}));

mock.module('./settings-store', () => ({
  readAutoRestartEnabled: () => {
    callOrder.push('readAutoRestartEnabled');
    return enabled;
  },
  writeAutoRestartEnabled: () => {},
  readLastRestartAt: () => lastRestartAt,
  readLatestAutoRestartAt: () => lastRestartAt,
  readDevRestartLastAt: () => 0,
  writeDevRestartLastAt: () => {},
  writeLastRestartAt: (_ts: number) => {
    callOrder.push('writeLastRestartAt');
  },
  readDeferCount: () => deferCount,
  writeDeferCount: (count: number) => {
    callOrder.push(`writeDeferCount:${count}`);
    deferCount = count;
  },
}));

// Every export: mock.module replaces the module process-wide.
mock.module('./dependency-preflight', () => ({
  DEPENDENCY_LOCKFILES: [],
  readPinnedBunVersion: () => '1.3.13',
  checkDependencyToolchain: () => depBlocker,
  dependencyGate: () => {
    callOrder.push('dependencyGate');
    return Promise.resolve(depBlocker);
  },
}));

mock.module('../../agents/agent-process-tracker', () => ({
  countLiveTrackedProcesses: (_role: string) => auxChildren,
}));

mock.module('../../workflow/auto-merge-watcher', () => ({
  AutoMergeWatcher: {
    getInstance: () => ({ isMerging: () => isMergingFlag }),
  },
}));

mock.module('../../system/shutdown-sequence', () => ({
  isShutdownScheduled: () => false,
  scheduleShutdownSequence: (prefix: string, exitCode: number) => {
    callOrder.push(`scheduleShutdownSequence:${prefix}:${exitCode}`);
  },
}));

mock.module('../../communication/notification-service', () => ({
  createNotification: (params: { type: string; title: string; message: string }) => {
    callOrder.push(`createNotification:${params.type}`);
    return notificationFails
      ? Promise.reject(new Error('notification down'))
      : Promise.resolve({ id: 1 });
  },
}));

mock.module('../../../routes/agents/system/agent-system-router', () => ({
  getAgentSystemSnapshot: () => {
    callOrder.push('getAgentSystemSnapshot');
    const snap = snapshots[snapshotIndex] ?? idleSnapshot;
    snapshotIndex += 1;
    return Promise.resolve({
      status: 'healthy',
      interruptedExecutions: 0,
      activePreviewCount: 0,
      serverTime: new Date().toISOString(),
      ...snap,
    });
  },
}));

/** Warnings the scheduler wrote, so the visible-decline behaviour is testable. */
const warnings: { reason?: string; msg: string }[] = [];

mock.module('../../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: (fields: { reason?: string } | string, msg?: string) =>
      warnings.push(
        typeof fields === 'string' ? { msg: fields } : { reason: fields?.reason, msg: msg ?? '' },
      ),
    error: () => {},
    debug: () => {},
  }),
}));

// A held restart is recorded in the cycle log, not warned: waiting is the
// design (#1573). The once-per-reason rule is what these tests pin.
const cycleEvents: { evt: string; cause?: string }[] = [];
mock.module('../../observability/cycle-event-logger', () => ({
  logCycleEvent: (evt: string, fields: { cause?: string } = {}) =>
    cycleEvents.push({ evt, cause: fields.cause }),
  getCycleLogFilePath: () => '/tmp/fake-cycle.ndjson',
  _resetForTests: () => {},
}));

// restart-wait reads the running themes lazily from the database when a wait begins.
mock.module('../../../config/database', () => ({
  prisma: { themeAutoRun: { findMany: async () => [{ themeId: 1 }] } },
}));

const { AutoRestartMergedCodeScheduler } = await import('./index');
const { resetUiActivity, recordUiRequest } = await import('./ui-activity-tracker');
const { isRestartWaitActive, resetRestartWaitCache } = await import('./restart-wait');
const { writeRestartWaitState } = await import('./restart-wait-store');

/** Fresh scheduler with the private startupCommit primed (runOnce is driven directly). */
function makeScheduler(startupCommit: string | null = 'startup123'): {
  runOnce(): Promise<boolean>;
  evaluateBoundaryRestart(): Promise<boolean>;
} {
  const scheduler = new AutoRestartMergedCodeScheduler();
  (scheduler as unknown as { startupCommit: string | null }).startupCommit = startupCommit;
  return scheduler;
}

beforeEach(() => {
  writeRestartWaitState({});
  resetRestartWaitCache();
  callOrder.length = 0;
  warnings.length = 0;
  cycleEvents.length = 0;
  enabled = true;
  aheadCount = 3;
  changedPaths = ['rapitas-backend/services/workflow/workflow-runner.ts'];
  clean = true;
  ffOk = true;
  snapshots = [idleSnapshot, idleSnapshot];
  snapshotIndex = 0;
  lastRestartAt = 0;
  deferCount = 0;
  auxChildren = 0;
  isMergingFlag = false;
  notificationFails = false;
  depBlocker = null;
  resetUiActivity();
  delete process.env.RAPITAS_PRIMARY_BRANCH;
});

describe('runOnce — success path', () => {
  test('runs fetch → snapshot → clean → ff → recheck → notify → stamp → shutdown in order', async () => {
    const fired = await makeScheduler().runOnce();
    expect(fired).toBe(true);
    expect(callOrder).toEqual([
      'readAutoRestartEnabled',
      'fetchAndCountAhead:startup123:develop',
      'listChangedPaths:startup123:develop',
      'getAgentSystemSnapshot',
      'isWorkingTreeClean',
      'dependencyGate',
      'fastForwardToRemote:develop',
      'getAgentSystemSnapshot',
      'createNotification:system',
      'writeLastRestartAt',
      'scheduleShutdownSequence:[auto-restart]:75',
    ]);
  });

  test('honours RAPITAS_PRIMARY_BRANCH for fetch and merge', async () => {
    process.env.RAPITAS_PRIMARY_BRANCH = 'main';
    await makeScheduler().runOnce();
    expect(callOrder).toContain('fetchAndCountAhead:startup123:main');
    expect(callOrder).toContain('fastForwardToRemote:main');
  });
});

describe('runOnce — early-exit gates', () => {
  test('toggle off: no git I/O at all', async () => {
    enabled = false;
    expect(await makeScheduler().runOnce()).toBe(false);
    expect(callOrder).toEqual(['readAutoRestartEnabled']);
  });

  test('missing startup commit: stops before fetch', async () => {
    expect(await makeScheduler(null).runOnce()).toBe(false);
    expect(callOrder).toEqual(['readAutoRestartEnabled']);
  });

  test('fetch failure (null): stops before snapshot', async () => {
    aheadCount = null;
    expect(await makeScheduler().runOnce()).toBe(false);
    expect(callOrder.some((c) => c === 'getAgentSystemSnapshot')).toBe(false);
  });

  test('aheadCount 0: stops before snapshot', async () => {
    aheadCount = 0;
    expect(await makeScheduler().runOnce()).toBe(false);
    expect(callOrder.some((c) => c === 'getAgentSystemSnapshot')).toBe(false);
  });

  // It now looks at the system to see whether the idle itself should count
  // as the boundary, but one poll is not yet enough: still no pull, no restart.
  test('UI-only merge: batched to the boundary — no pull, no restart', async () => {
    changedPaths = [
      'rapitas-frontend/src/components/task-card/task-card.tsx',
      'rapitas-frontend/src/app/page.tsx',
    ];
    expect(await makeScheduler().runOnce()).toBe(false);
    expect(callOrder.some((c) => c.startsWith('listChangedPaths'))).toBe(true);
    expect(callOrder.some((c) => c.startsWith('fastForwardToRemote'))).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });

  test('unknown change set ([]): batched to the boundary (safe side)', async () => {
    changedPaths = [];
    expect(await makeScheduler().runOnce()).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });

  /**
   * Batching waits for an auto-run task to finish. With auto-run stopped that
   * never happens, and measured on 2026-10-20 four merges sat unactivated for a
   * day while the poller declined silently every tick. Sustained idle is a
   * boundary too — and the quieter the system, the safer a restart is.
   */
  /**
   * Measured 2026-10-20: the idle escalation fired four times, pulled, then
   * declined here every time while the log said nothing. A system-busy wait
   * does not raise the deferral count either, so it can go on indefinitely —
   * if it does, the reason has to be readable.
   */
  describe('a held restart says so', () => {
    const uiOnly = ['rapitas-frontend/src/app/page.tsx'];

    test('records which gate is holding it, without a warning', async () => {
      changedPaths = uiOnly;
      auxChildren = 1; // a live aux CLI child: a system-busy wait
      snapshots = [idleSnapshot, idleSnapshot];
      await makeScheduler().evaluateBoundaryRestart();
      const held = cycleEvents.filter((e) => e.evt === 'restart.waiting');
      expect(held).toHaveLength(1);
      expect(held[0].cause).toBeTruthy();
      expect(warnings.filter((w) => w.msg.includes('pulled but not activated'))).toEqual([]);
    });

    // Once per reason, not once per poll: a stuck deploy should be visible,
    // not drown the log every fifteen minutes.
    test('says it once, not on every poll', async () => {
      changedPaths = uiOnly;
      auxChildren = 1;
      snapshots = [idleSnapshot, idleSnapshot, idleSnapshot, idleSnapshot];
      const scheduler = makeScheduler();
      await scheduler.evaluateBoundaryRestart();
      await scheduler.evaluateBoundaryRestart();
      expect(cycleEvents.filter((e) => e.evt === 'restart.waiting')).toHaveLength(1);
    });

    test('says it again when a different gate takes over', async () => {
      changedPaths = uiOnly;
      snapshots = [idleSnapshot, idleSnapshot, idleSnapshot, idleSnapshot];
      const scheduler = makeScheduler();

      auxChildren = 1;
      await scheduler.evaluateBoundaryRestart();
      auxChildren = 0;
      isMergingFlag = true;
      await scheduler.evaluateBoundaryRestart();

      const held = cycleEvents.filter((e) => e.evt === 'restart.waiting');
      expect(held).toHaveLength(2);
      expect(held[0].cause).not.toBe(held[1].cause);
    });
  });

  describe('runOnce — idle counts as a boundary', () => {
    const uiOnly = ['rapitas-frontend/src/app/page.tsx'];

    test('activates a batched merge once the system has stayed idle', async () => {
      changedPaths = uiOnly;
      snapshots = [idleSnapshot, idleSnapshot, idleSnapshot, idleSnapshot];
      const scheduler = makeScheduler();

      expect(await scheduler.runOnce()).toBe(false); // first idle poll: not yet
      expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);

      expect(await scheduler.runOnce()).toBe(true); // second: idle is the boundary
      expect(callOrder).toContain('scheduleShutdownSequence:[auto-restart-boundary]:75');
    });

    // The whole point is that it only fires when nothing is happening.
    test('a busy system resets the count rather than counting toward it', async () => {
      changedPaths = uiOnly;
      snapshots = [
        idleSnapshot,
        { ...idleSnapshot, runningExecutions: 1 },
        idleSnapshot,
        idleSnapshot,
      ];
      const scheduler = makeScheduler();

      expect(await scheduler.runOnce()).toBe(false); // idle 1
      expect(await scheduler.runOnce()).toBe(false); // busy — back to zero
      expect(await scheduler.runOnce()).toBe(false); // idle 1 again, not 2
      expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
    });

    test('queued work counts as busy', async () => {
      changedPaths = uiOnly;
      snapshots = [
        { ...idleSnapshot, queueDepth: 2 },
        { ...idleSnapshot, queueDepth: 2 },
      ];
      const scheduler = makeScheduler();
      expect(await scheduler.runOnce()).toBe(false);
      expect(await scheduler.runOnce()).toBe(false);
      expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
    });

    test('how long idle must last is configurable', async () => {
      process.env.RAPITAS_RESTART_IDLE_BOUNDARY_POLLS = '1';
      try {
        changedPaths = uiOnly;
        snapshots = [idleSnapshot, idleSnapshot, idleSnapshot];
        expect(await makeScheduler().runOnce()).toBe(true);
        expect(callOrder).toContain('scheduleShutdownSequence:[auto-restart-boundary]:75');
      } finally {
        delete process.env.RAPITAS_RESTART_IDLE_BOUNDARY_POLLS;
      }
    });

    // Escalating asks evaluateBoundaryRestart, which keeps every gate it had —
    // the idle count decides WHEN to ask, never whether the answer is yes.
    test('escalating still obeys the boundary gates', async () => {
      process.env.RAPITAS_RESTART_IDLE_BOUNDARY_POLLS = '1';
      try {
        changedPaths = uiOnly;
        auxChildren = 1; // a live aux CLI child: the boundary path must wait
        snapshots = [idleSnapshot, idleSnapshot, idleSnapshot];
        expect(await makeScheduler().runOnce()).toBe(false);
        expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
      } finally {
        delete process.env.RAPITAS_RESTART_IDLE_BOUNDARY_POLLS;
      }
    });
  });

  test('machinery merge: fires immediately (classification passes)', async () => {
    changedPaths = ['rapitas-frontend/src/app/page.tsx', 'rapitas-desktop/scripts/dev.js'];
    expect(await makeScheduler().runOnce()).toBe(true);
    expect(callOrder).toContain('scheduleShutdownSequence:[auto-restart]:75');
  });

  test('busy system (decision gate): no pull, no restart', async () => {
    snapshots = [{ ...idleSnapshot, activeExecutions: 1 }];
    expect(await makeScheduler().runOnce()).toBe(false);
    expect(callOrder.some((c) => c === 'isWorkingTreeClean')).toBe(false);
    expect(callOrder.some((c) => c.startsWith('fastForwardToRemote'))).toBe(false);
  });

  test.each([45, 61])('60-min floor (was 30): stamp %i min old', async (m) => {
    lastRestartAt = Date.now() - m * 60_000;
    expect(await makeScheduler().runOnce()).toBe(m > 60);
    expect(callOrder.includes('isWorkingTreeClean')).toBe(m > 60);
  });

  test('dirty tree: no ff-merge, no notification', async () => {
    clean = false;
    expect(await makeScheduler().runOnce()).toBe(false);
    expect(callOrder.some((c) => c.startsWith('fastForwardToRemote'))).toBe(false);
    expect(callOrder.some((c) => c.startsWith('createNotification'))).toBe(false);
  });

  test('ff-merge failure: no notification, no shutdown', async () => {
    ffOk = false;
    expect(await makeScheduler().runOnce()).toBe(false);
    expect(callOrder.some((c) => c.startsWith('createNotification'))).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });

  test('busy at final recheck: pull happened but restart deferred (no notification/stamp/shutdown)', async () => {
    snapshots = [idleSnapshot, { ...idleSnapshot, runningExecutions: 1 }];
    expect(await makeScheduler().runOnce()).toBe(false);
    expect(callOrder.some((c) => c.startsWith('fastForwardToRemote'))).toBe(true);
    expect(callOrder.some((c) => c.startsWith('createNotification'))).toBe(false);
    expect(callOrder.some((c) => c === 'writeLastRestartAt')).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });

  test('isShuttingDown at final recheck: restart deferred (dual-path guard)', async () => {
    snapshots = [idleSnapshot, { ...idleSnapshot, isShuttingDown: true }];
    expect(await makeScheduler().runOnce()).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });

  test('notification failure does not block the restart', async () => {
    notificationFails = true;
    expect(await makeScheduler().runOnce()).toBe(true);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(true);
  });
});

describe('evaluateBoundaryRestart — task-boundary path', () => {
  test('all quiet: clean → ff → notify → stamp → deferCount reset → boundary shutdown', async () => {
    changedPaths = ['rapitas-frontend/src/app/page.tsx']; // batched merges DO fire at the boundary
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(true);
    expect(callOrder).toEqual([
      'readAutoRestartEnabled',
      'fetchAndCountAhead:startup123:develop',
      'getAgentSystemSnapshot',
      'isWorkingTreeClean',
      'listChangedPaths:startup123:develop',
      'dependencyGate',
      'fastForwardToRemote:develop',
      'getAgentSystemSnapshot',
      'createNotification:system',
      'writeLastRestartAt',
      'writeDeferCount:0',
      'scheduleShutdownSequence:[auto-restart-boundary]:75',
    ]);
  });

  test('toggle off: nothing but the toggle read', async () => {
    enabled = false;
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(false);
    expect(callOrder).toEqual(['readAutoRestartEnabled']);
  });

  test('missing startup commit (scheduler never started): no-op', async () => {
    expect(await makeScheduler(null).evaluateBoundaryRestart()).toBe(false);
    expect(callOrder).toEqual(['readAutoRestartEnabled']);
  });

  test('no unactivated commits: stops before the snapshot', async () => {
    aheadCount = 0;
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(false);
    expect(callOrder.some((c) => c === 'getAgentSystemSnapshot')).toBe(false);
  });

  test('live aux CLI children: wait — no defer increment, no shutdown', async () => {
    auxChildren = 1;
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(false);
    expect(callOrder.some((c) => c.startsWith('writeDeferCount'))).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });

  test('auto-merge tick in flight: wait', async () => {
    isMergingFlag = true;
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });

  test.each([15, 61])('60-min floor (was 10): stamp %i min old', async (m) => {
    lastRestartAt = Date.now() - m * 60_000;
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(m > 60);
    expect(callOrder.includes('writeLastRestartAt')).toBe(m > 60);
  });

  test('UI active: defer — count persisted, no pull, no shutdown', async () => {
    recordUiRequest(Date.now());
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(false);
    expect(callOrder).toContain('writeDeferCount:1');
    expect(callOrder.some((c) => c === 'isWorkingTreeClean')).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });

  test('UI active at the deferral ceiling: forced restart with count reset', async () => {
    recordUiRequest(Date.now());
    deferCount = 5; // default RAPITAS_RESTART_MAX_DEFERRALS
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(true);
    expect(callOrder).toContain('writeDeferCount:0');
    expect(callOrder).toContain('scheduleShutdownSequence:[auto-restart-boundary]:75');
  });

  test('dirty tree at restart: skipped — stamps and shutdown never happen', async () => {
    clean = false;
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(false);
    expect(callOrder.some((c) => c === 'writeLastRestartAt')).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });

  test('ff failure at restart: no notification, no shutdown', async () => {
    ffOk = false;
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(false);
    expect(callOrder.some((c) => c.startsWith('createNotification'))).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });

  test('busy snapshot (running executions): wait', async () => {
    snapshots = [{ ...idleSnapshot, runningExecutions: 1 }];
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });
});

describe('start() guards', () => {
  test('does nothing when TAURI_BUILD != true', async () => {
    const originalTauri = process.env.TAURI_BUILD;
    delete process.env.TAURI_BUILD;
    const scheduler = new AutoRestartMergedCodeScheduler();
    await scheduler.start(60_000);
    expect(scheduler.getIsRunning()).toBe(false);
    expect(callOrder.some((c) => c === 'captureStartupCommit')).toBe(false);
    if (originalTauri !== undefined) process.env.TAURI_BUILD = originalTauri;
  });

  // #1132: `bun run dev:stable` is relaunched by a supervisor but is not a Tauri
  // build, so TAURI_BUILD alone left self-deploy silently off for hours.
  test('starts under the explicit RAPITAS_RESTART_SUPERVISED=true opt-in (#1132)', async () => {
    const originalTauri = process.env.TAURI_BUILD;
    delete process.env.TAURI_BUILD;
    process.env.RAPITAS_RESTART_SUPERVISED = 'true';
    enabled = false;
    const scheduler = new AutoRestartMergedCodeScheduler();
    await scheduler.start(60 * 60 * 1000);
    expect(scheduler.getIsRunning()).toBe(true);
    scheduler.stop();
    delete process.env.RAPITAS_RESTART_SUPERVISED;
    if (originalTauri !== undefined) process.env.TAURI_BUILD = originalTauri;
  });

  test('declining to start is a warning, not a debug line the log file drops (#1132)', async () => {
    const originalTauri = process.env.TAURI_BUILD;
    delete process.env.TAURI_BUILD;
    delete process.env.RAPITAS_RESTART_SUPERVISED;
    warnings.length = 0;
    cycleEvents.length = 0;
    await new AutoRestartMergedCodeScheduler().start(60_000);
    expect(warnings.some((w) => w.msg.includes('RAPITAS_RESTART_SUPERVISED'))).toBe(true);
    if (originalTauri !== undefined) process.env.TAURI_BUILD = originalTauri;
  });

  test('starts and stops under TAURI_BUILD=true', async () => {
    const originalTauri = process.env.TAURI_BUILD;
    process.env.TAURI_BUILD = 'true';
    enabled = false; // keep the immediate runOnce a no-op
    const scheduler = new AutoRestartMergedCodeScheduler();
    await scheduler.start(60 * 60 * 1000);
    expect(scheduler.getIsRunning()).toBe(true);
    expect(callOrder).toContain('captureStartupCommit');
    scheduler.stop();
    expect(scheduler.getIsRunning()).toBe(false);
    if (originalTauri === undefined) delete process.env.TAURI_BUILD;
    else process.env.TAURI_BUILD = originalTauri;
  });
});

for (const mode of ['poll', 'boundary'] as const) {
  for (const stage of ['initial', 'final'] as const) {
    test(`${mode} restart refuses unknown ownership at ${stage} observation`, async () => {
      const unknown = { ...idleSnapshot, activeExecutionsDegraded: true };
      snapshots = stage === 'initial' ? [unknown] : [idleSnapshot, unknown];
      const scheduler = makeScheduler();
      const result =
        mode === 'poll' ? await scheduler.runOnce() : await scheduler.evaluateBoundaryRestart();
      expect(result).toBe(false);
      expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
      expect(callOrder.some((c) => c.startsWith('createNotification'))).toBe(false);
    });
  }
}

for (const field of ['activeExecutions', 'runningExecutions', 'queueDepth'] as const) {
  test(`boundary rechecks ${field} after pull before shutdown`, async () => {
    snapshots = [idleSnapshot, { ...idleSnapshot, [field]: 1 }];
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });
}

// #1403: after the pull dev.js reinstalls changed lockfiles and refuses to
// start the backend if it cannot. Both automatic paths must hold the pull when
// that refusal is already certain, rather than pull and strand the system.
describe('dependency gate', () => {
  test('runOnce does not pull or restart when the dependency gate refuses', async () => {
    depBlocker = 'dependency-toolchain-mismatch';
    expect(await makeScheduler().runOnce()).toBe(false);
    expect(callOrder).toContain('dependencyGate');
    expect(callOrder.some((c) => c.startsWith('fastForwardToRemote'))).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });

  test('the task-boundary path does not pull or restart when the gate refuses', async () => {
    depBlocker = 'dependency-toolchain-mismatch';
    changedPaths = ['rapitas-backend/bun.lock'];
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(false);
    expect(callOrder).toContain('dependencyGate');
    expect(callOrder.some((c) => c.startsWith('fastForwardToRemote'))).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });
});

// Task 1562: queued items of a paused theme must not hold the boundary restart.
describe('paused-theme queue items', () => {
  test('the boundary restart fires when the only queued items belong to a paused theme', async () => {
    const parked = { ...idleSnapshot, queueDepth: 1, dispatchableQueueDepth: 0 };
    snapshots = [parked, parked];
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(true);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(true);
  });

  test('a queued item of a running theme still holds it', async () => {
    const live = { ...idleSnapshot, queueDepth: 1, dispatchableQueueDepth: 1 };
    snapshots = [live, live];
    expect(await makeScheduler().evaluateBoundaryRestart()).toBe(false);
    expect(callOrder.some((c) => c.startsWith('scheduleShutdownSequence'))).toBe(false);
  });
});

// Task 1562: the poller feeds the restart wait.
describe('restart wait wiring', () => {
  test('a schema merge enters the wait at once and logs it in the cycle log', async () => {
    changedPaths = ['rapitas-backend/prisma/schema/task.prisma'];
    // Busy, so the poller itself does not restart: only the wait is under test.
    snapshots = [{ ...idleSnapshot, activeExecutions: 1 }];
    await makeScheduler().runOnce();
    expect(isRestartWaitActive()).toBe(true);
    expect(cycleEvents.some((e) => e.evt === 'restart.wait_started')).toBe(true);
    resetRestartWaitCache();
  });

  test('an ordinary merge does not enter the wait before 30 minutes', async () => {
    changedPaths = ['rapitas-frontend/src/a.tsx'];
    await makeScheduler().runOnce();
    expect(isRestartWaitActive()).toBe(false);
    expect(cycleEvents.some((e) => e.evt === 'restart.wait_started')).toBe(false);
  });
});
