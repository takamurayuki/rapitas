/**
 * deploy-now.test
 *
 * Deploying on request. The point of this path is that the timing gates do
 * not apply and the safety gates do, so that is what is tested: a system in
 * the middle of work is refused with the blockers named, and a quiet one
 * deploys no matter how recently it last restarted or how recently the UI
 * was touched.
 */
import { describe, expect, test, beforeEach, afterAll, mock } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// deployNow writes the shared restart stamp; keep it out of the real ~/.rapitas.
const originalDataDir = process.env.RAPITAS_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), 'deploy-now-'));
process.env.RAPITAS_DATA_DIR = dataDir;
const STAMP = join(dataDir, '.auto-restart-merged-code-last-at');
afterAll(() => {
  if (originalDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = originalDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

/**
 * The module's own source, read so the tests below can assert what it does
 * NOT reach for.
 *
 * `import.meta.dir` rather than a file URL: this file first used
 * `new URL(...).pathname.slice(1)`, which strips the slash before a Windows
 * drive letter — and turns `/home/runner/...` on Linux into a relative path.
 * Green locally, ENOENT in CI. `import.meta.dir` is already a native path on
 * whichever platform is running, so there is nothing to convert.
 */
const ownSource = () => Bun.file(join(import.meta.dir, 'deploy-now.ts')).text();

/** What the stand-in git layer reports. */
let ahead: number | null = 3;
let clean = true;
let fastForwarded = true;
/** What the stand-in system looks like. */
let snapshot: {
  activeExecutions: number;
  runningExecutions: number;
  queueDepth: number;
  dispatchableQueueDepth?: number;
  isShuttingDown: boolean;
  activeExecutionsDegraded: boolean;
} = {
  activeExecutions: 0,
  runningExecutions: 0,
  queueDepth: 0,
  isShuttingDown: false,
  activeExecutionsDegraded: false,
};
let auxChildren = 0;
let merging = false;
/** What the stand-in dependency gate answers for the pending change set. */
let depBlocker: 'dependency-toolchain-mismatch' | null = null;
let gatedPaths: readonly string[] | null = null;
/** What happened. */
let pulled = false;
let shutdown: string | null = null;
let notified = false;
/** Arguments of every fetchAndCountAhead call (limit 0 = never reuse a cached fetch). */
const aheadCalls: unknown[][] = [];

// All five exports, not the three used here: `mock.module` replaces the whole
// module process-wide, and `index.test.ts` in the same run imports
// captureStartupCommit and listChangedPaths. Leaving them out makes that file
// stop with one error and drop its forty-five tests from the count.
mock.module('./git-io', () => ({
  captureStartupCommit: async () => 'abc1234',
  listChangedPaths: async () => ['rapitas-backend/bun.lock'],
  fetchAndCountAhead: async (...args: unknown[]) => {
    aheadCalls.push(args);
    return ahead;
  },
  isWorkingTreeClean: async () => clean,
  fastForwardToRemote: async () => {
    pulled = fastForwarded;
    return fastForwarded;
  },
}));

// Every export, for the same process-wide reason as git-io above.
mock.module('./dependency-preflight', () => ({
  DEPENDENCY_LOCKFILES: [],
  readPinnedBunVersion: () => '1.3.13',
  checkDependencyToolchain: () => depBlocker,
  dependencyGate: async (paths: readonly string[]) => {
    gatedPaths = paths;
    return depBlocker;
  },
}));

mock.module('../../../routes/agents/system/agent-system-router', () => ({
  getAgentSystemSnapshot: async () => snapshot,
}));

mock.module('../../agents/agent-process-tracker', () => ({
  countLiveTrackedProcesses: () => auxChildren,
}));

mock.module('../../workflow/auto-merge-watcher', () => ({
  AutoMergeWatcher: { getInstance: () => ({ isMerging: () => merging }) },
}));

mock.module('../../communication/notification-service', () => ({
  createNotification: async () => {
    notified = true;
  },
}));

mock.module('../../system/shutdown-sequence', () => ({
  scheduleShutdownSequence: (tag: string) => {
    shutdown = tag;
  },
}));

const { deployNow, inspectDeploy } = await import('./deploy-now');

beforeEach(() => {
  aheadCalls.length = 0;
  ahead = 3;
  clean = true;
  fastForwarded = true;
  snapshot = {
    activeExecutions: 0,
    runningExecutions: 0,
    queueDepth: 0,
    isShuttingDown: false,
    activeExecutionsDegraded: false,
  };
  auxChildren = 0;
  merging = false;
  depBlocker = null;
  gatedPaths = null;
  pulled = false;
  shutdown = null;
  notified = false;
});

describe('deploying on request', () => {
  test('pulls and restarts when the system is quiet', async () => {
    const result = await deployNow('abc1234');
    expect(result).toMatchObject({ deployed: true, reason: 'deployed', aheadCount: 3 });
    expect(pulled).toBe(true);
    expect(shutdown).toBe('[deploy-now]');
  });

  test('says so rather than restarting when there is nothing waiting', async () => {
    ahead = 0;
    const result = await deployNow('abc1234');
    expect(result).toMatchObject({ deployed: false, reason: 'nothing-to-activate' });
    expect(shutdown).toBeNull();
    expect(pulled).toBe(false);
  });

  // The whole reason this path exists: the automatic one waits 15 minutes a
  // poll, then two idle polls, then three minutes of UI silence. A request is
  // not a poll, so none of that is consulted here — no clock is ever READ in this
  // function at all, which is what makes it answerable on demand.
  test('consults no clock: not the last restart, not UI activity', async () => {
    const source = await ownSource();
    expect(source).not.toContain('resolveRestartMinIntervalMs');
    expect(source).not.toContain('resolveRestartUiQuietMs');
    expect(source).not.toContain('getLastUiRequestAt');
    expect(source).not.toContain('readDeferCount');
  });

  // The automatic path is governed by a toggle because it acts on its own. A
  // person asking for it is not that, so the toggle does not apply.
  // Task 1562: an item of a paused theme cannot run on its own, so it must not
  // refuse the deploy (2026-11-26: item 4713 refused /deploy/now).
  test('deploys when the only queued items belong to paused themes', async () => {
    snapshot.queueDepth = 1;
    snapshot.dispatchableQueueDepth = 0;
    const result = await deployNow('abc1234');
    expect(result).toMatchObject({ deployed: true, reason: 'deployed' });
    expect(shutdown).not.toBeNull();
  });

  test('still refuses when a queued item belongs to a running theme', async () => {
    snapshot.queueDepth = 1;
    snapshot.dispatchableQueueDepth = 1;
    const result = await deployNow('abc1234');
    expect(result).toMatchObject({ deployed: false, reason: 'queue-not-empty' });
    expect(shutdown).toBeNull();
  });

  test('inspect reports ready for the paused-theme case too', async () => {
    snapshot.queueDepth = 2;
    snapshot.dispatchableQueueDepth = 0;
    expect(await inspectDeploy('abc1234')).toMatchObject({ ready: true, reason: 'deployed' });
  });

  test('does not consult the auto-restart toggle', async () => {
    const source = await ownSource();
    expect(source).not.toContain('readAutoRestartEnabled');
  });

  // Safety gates are the ones that stay. Each must refuse, and must name
  // itself: a refusal nobody can read is how the automatic path hid a stuck
  // deploy for a day.
  test.each([
    ['an agent is running', () => void (snapshot.runningExecutions = 1), 'running-executions'],
    ['an execution is active', () => void (snapshot.activeExecutions = 2), 'active-executions'],
    ['the queue is not empty', () => void (snapshot.queueDepth = 1), 'queue-not-empty'],
    ['a merge is in flight', () => void (merging = true), 'merge-in-flight'],
    ['an aux CLI child is alive', () => void (auxChildren = 1), 'aux-children'],
    ['the process is shutting down', () => void (snapshot.isShuttingDown = true), 'shutting-down'],
  ])('refuses while %s', async (_label, arrange, reason) => {
    arrange();
    const result = await deployNow('abc1234');
    expect(result).toMatchObject({ deployed: false, reason });
    expect(shutdown).toBeNull();
    expect(pulled).toBe(false);
  });

  // Self-dev agents edit the primary checkout; pulling over their work would
  // destroy it. Refused before the fast-forward, not after.
  test('refuses over uncommitted work in the checkout', async () => {
    clean = false;
    const result = await deployNow('abc1234');
    expect(result).toMatchObject({ deployed: false, reason: 'working-tree-dirty' });
    expect(pulled).toBe(false);
    expect(shutdown).toBeNull();
  });

  // #1403: dev.js reinstalls a changed lockfile after the pull and refuses to
  // start the backend if it cannot. When the pinned bun is not even there,
  // that refusal is certain, so the pull must not happen at all.
  test('refuses before pulling when the incoming lockfile cannot be installed', async () => {
    depBlocker = 'dependency-toolchain-mismatch';
    const result = await deployNow('abc1234');
    expect(result).toMatchObject({ deployed: false, reason: 'dependency-toolchain-mismatch' });
    expect(gatedPaths).toEqual(['rapitas-backend/bun.lock']);
    expect(pulled).toBe(false);
    expect(shutdown).toBeNull();
  });

  test('inspectDeploy reports the same dependency blocker without pulling', async () => {
    depBlocker = 'dependency-toolchain-mismatch';
    const result = await inspectDeploy('abc1234');
    expect(result).toMatchObject({ ready: false, reason: 'dependency-toolchain-mismatch' });
    expect(pulled).toBe(false);
  });

  // A diverged checkout cannot fast-forward. Restarting anyway would relaunch
  // on the same old commit and look like the deploy silently did nothing.
  test('does not restart when the fast-forward fails', async () => {
    fastForwarded = false;
    const result = await deployNow('abc1234');
    expect(result).toMatchObject({ deployed: false, reason: 'fast-forward-failed' });
    expect(shutdown).toBeNull();
  });

  // Without a startup commit there is nothing to compare against: the
  // scheduler never started, which means this is not the dev orchestrator.
  test('refuses when it does not know what it started on', async () => {
    const result = await deployNow(null);
    expect(result).toMatchObject({ deployed: false, reason: 'no-startup-commit' });
    expect(shutdown).toBeNull();
  });

  test('says so when it cannot reach the remote', async () => {
    ahead = null;
    const result = await deployNow('abc1234');
    expect(result).toMatchObject({ deployed: false, reason: 'ahead-unknown' });
    expect(shutdown).toBeNull();
  });

  test('tells the user it is going down before it goes', async () => {
    await deployNow('abc1234');
    expect(notified).toBe(true);
  });

  // Task 1548: the automatic paths now wait 60 minutes after any restart. A
  // request must not: a restart 5 minutes ago still deploys at once, and the
  // stamp is renewed so the next AUTOMATIC restart waits behind this one.
  test('deploys right after a restart and renews the shared stamp', async () => {
    const fiveMinutesAgo = Date.now() - 5 * 60_000;
    writeFileSync(STAMP, String(fiveMinutesAgo));
    const result = await deployNow('abc1234');
    expect(result).toMatchObject({ deployed: true, reason: 'deployed' });
    expect(shutdown).toBe('[deploy-now]');
    expect(Number(readFileSync(STAMP, 'utf8'))).toBeGreaterThan(fiveMinutesAgo);
  });

  test('a refused request leaves the stamp alone', async () => {
    writeFileSync(STAMP, '1000');
    clean = false;
    await deployNow('abc1234');
    expect(readFileSync(STAMP, 'utf8')).toBe('1000');
  });
});

describe('fetch freshness', () => {
  test('deployNow asks for a fresh fetch: limit 0, never the cached window', async () => {
    await deployNow('abc1234');
    expect(aheadCalls).toEqual([['abc1234', 'develop', 0]]);
  });

  test('inspectDeploy asks for a fresh fetch: limit 0 too', async () => {
    await inspectDeploy('abc1234');
    expect(aheadCalls).toEqual([['abc1234', 'develop', 0]]);
  });

  test('no startup commit: no fetch at all', async () => {
    await deployNow(null);
    await inspectDeploy(null);
    expect(aheadCalls).toEqual([]);
  });
});
