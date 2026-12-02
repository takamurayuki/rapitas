/**
 * github-outage — the watcher holds while GitHub is down (task 1731, acceptance 2/3/4)
 *
 * Drives the REAL AutoMergeWatcher.tick → REAL findCandidates → REAL decideTerminalState with a
 * fake status page and fake gh. During an outage (or a suspicion on the same repository) no
 * CI-based ci_repair, cancelled-rerun budget, CI timeout, give-up or merge may happen; with no
 * outage every branch runs exactly as before.
 */
import { describe, test, expect, beforeAll, beforeEach } from 'bun:test';
import {
  fx,
  spies,
  installWatcherHarness,
  resetHarness,
  statusWith,
  probeOf,
  run,
} from './watcher-harness';
import type { PrProbe, StatusSummary } from '../classify';

installWatcherHarness();

type Watcher = { tick: () => Promise<void> };
let watcher: Watcher;
let gate: typeof import('../gate');
let state: typeof import('../state');

const T0 = Date.parse('2026-12-03T00:00:00Z');
let clock = T0;
let status: StatusSummary | null = null;
let probes = new Map<number, PrProbe | null>();

const OUTAGE = statusWith({ Actions: 'major_outage' });

beforeAll(async () => {
  watcher = (await import('../../auto-merge-watcher')).AutoMergeWatcher.getInstance();
  gate = await import('../gate');
  state = await import('../state');
});

beforeEach(() => {
  resetHarness();
  state._resetGithubOutageStateForTests();
  clock = T0;
  status = statusWith();
  probes = new Map();
  gate._setGithubOutageDepsForTests({
    now: () => clock,
    fetchStatus: async () => status,
    probePr: async (_cwd, n) => probes.get(n) ?? null,
    rerun: async () => true,
    cancel: async () => true,
    updateBranch: async () => true,
    createEmptyCommit: async () => ({ ok: true, sha: 'new' }),
  });
});

const exhaustedWrites = () =>
  spies.recordTransition.mock.calls.filter(
    (c) => (c[0] as { cause?: string }).cause === 'auto_merge_exhausted',
  );

describe('outage: process() is never entered', () => {
  test('a red PR: no ci_repair, no cancelled rerun, no timeout, no merge, no mark — held and listed', async () => {
    status = OUTAGE;
    fx.tasks = [{ taskId: 11, prNumber: 101 }];
    fx.checks.set(101, 'fail');
    await watcher.tick();
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
    expect(spies.handleCancelledChecks).toHaveBeenCalledTimes(0);
    expect(spies.handlePendingTimeout).toHaveBeenCalledTimes(0);
    expect(spies.handleGreenPr).toHaveBeenCalledTimes(0);
    expect(spies.mark).toHaveBeenCalledTimes(0);
    const snap = state.getGithubOutageSnapshot();
    expect(snap.kind).toBe('outage');
    expect(snap.waiting.map((w) => w.taskId)).toEqual([11]);
  });

  test('a green PR is not merged during an outage (CI is not skipped, merge waits for recovery)', async () => {
    status = OUTAGE;
    fx.tasks = [{ taskId: 12, prNumber: 102 }];
    fx.checks.set(102, 'pass');
    await watcher.tick();
    expect(spies.handleGreenPr).toHaveBeenCalledTimes(0);
  });

  test('required checks missing with merge state CLEAN (the no-CI fallback) does not merge', async () => {
    status = OUTAGE;
    fx.tasks = [{ taskId: 13, prNumber: 103 }];
    fx.checks.set(103, 'unknown');
    fx.mergeState = 'CLEAN';
    await watcher.tick();
    expect(spies.handleGreenPr).toHaveBeenCalledTimes(0);
  });

  test('a PR pending past 90 minutes does not time out', async () => {
    status = OUTAGE;
    fx.tasks = [{ taskId: 14, prNumber: 104 }];
    fx.checks.set(104, 'pending');
    clock = T0 + 5 * 60 * 60_000;
    await watcher.tick();
    expect(spies.handlePendingTimeout).toHaveBeenCalledTimes(0);
  });
});

describe('a failing hold decision', () => {
  const failingClock = () =>
    gate._setGithubOutageDepsForTests({
      now: () => {
        throw new Error('clock broke');
      },
      fetchStatus: async () => status,
    });

  test('during a known outage it still holds: no ci_repair', async () => {
    status = OUTAGE;
    fx.tasks = [{ taskId: 15, prNumber: 105 }];
    fx.checks.set(105, 'fail');
    await watcher.tick(); // the episode is open
    failingClock();
    await watcher.tick();
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
  });

  test('with no outage it behaves as before: ci_repair runs', async () => {
    fx.tasks = [{ taskId: 16, prNumber: 106 }];
    fx.checks.set(106, 'fail');
    failingClock();
    await watcher.tick();
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(1);
  });
});

describe('suspected: the whole repository waits (d3=B)', () => {
  test('a symptom on PR A holds red PR B in the same repo; PR C in another repo proceeds', async () => {
    fx.tasks = [
      { taskId: 21, prNumber: 201 },
      { taskId: 22, prNumber: 202 },
      { taskId: 23, prNumber: 203 },
    ];
    probes.set(201, probeOf({ requiredRuns: { 'test-lint.yml': [] }, anyRunCount: 0 }));
    probes.set(202, probeOf({ requiredRuns: { 'test-lint.yml': [run(2)] } }));
    probes.set(203, probeOf({}, 'https://github.com/o/other'));
    await watcher.tick(); // learns the candidates
    clock = T0 + 6 * 60_000;
    await watcher.tick(); // first sighting of A's head
    expect(state.getGithubOutageSnapshot().kind).toBe('none');
    fx.checks.set(202, 'fail');
    fx.checks.set(203, 'fail');
    spies.handleCiFailure.mockClear();
    clock = T0 + 27 * 60_000;
    await watcher.tick(); // A: no run for 21 minutes → suspected
    expect(state.getGithubOutageSnapshot().kind).toBe('suspected');
    const failed = spies.handleCiFailure.mock.calls.map((c) => (c[0] as { taskId: number }).taskId);
    expect(failed).toEqual([23]);
  });
});

describe('candidate discovery: give-up and back-off', () => {
  test('12 blocks during an outage: no auto_merge_exhausted is written and the PR stays a candidate', async () => {
    status = OUTAGE;
    fx.tasks = [{ taskId: 31, prNumber: 301 }];
    fx.totalBlocks = 12;
    await watcher.tick();
    expect(exhaustedWrites()).toHaveLength(0);
    expect(spies.notify).toHaveBeenCalledTimes(0);
    expect(state.getGithubOutageSnapshot().waiting.map((w) => w.taskId)).toEqual([31]);
  });

  test('12 blocks with no outage: parked as before (backward compatible)', async () => {
    fx.tasks = [{ taskId: 32, prNumber: 302 }];
    fx.totalBlocks = 12;
    await watcher.tick();
    expect(exhaustedWrites()).toHaveLength(1);
  });

  test('3 recent blocks: kept during an outage, backed off without one', async () => {
    status = OUTAGE;
    fx.tasks = [{ taskId: 33, prNumber: 303 }];
    fx.recentBlocks = 3;
    fx.totalBlocks = 3;
    await watcher.tick();
    expect(state.getGithubOutageSnapshot().waiting.map((w) => w.taskId)).toEqual([33]);

    resetHarness();
    state._resetGithubOutageStateForTests();
    gate._setGithubOutageDepsForTests({ now: () => clock, fetchStatus: async () => statusWith() });
    fx.tasks = [{ taskId: 33, prNumber: 303 }];
    fx.recentBlocks = 3;
    fx.checks.set(303, 'fail');
    await watcher.tick();
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
    expect(state.getOutageState().lastCandidates).toEqual([]);
  });
});

describe('no outage: unchanged', () => {
  test('red → handleCiFailure, green → handleGreenPr, pending → handlePendingTimeout', async () => {
    fx.tasks = [
      { taskId: 41, prNumber: 401 },
      { taskId: 42, prNumber: 402 },
      { taskId: 43, prNumber: 403 },
    ];
    fx.checks.set(401, 'fail');
    fx.checks.set(402, 'pass');
    fx.checks.set(403, 'pending');
    await watcher.tick();
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(1);
    expect(spies.handleGreenPr).toHaveBeenCalledTimes(1);
    expect(spies.handlePendingTimeout).toHaveBeenCalledTimes(1);
  });

  test('an unreadable status page with a stuck-looking PR is not an outage', async () => {
    status = null;
    fx.tasks = [{ taskId: 44, prNumber: 404 }];
    probes.set(404, probeOf({ requiredRuns: { 'test-lint.yml': [] }, anyRunCount: 0 }));
    fx.checks.set(404, 'fail');
    for (const m of [0, 6, 30]) {
      clock = T0 + m * 60_000;
      await watcher.tick();
    }
    expect(state.getGithubOutageSnapshot().kind).toBe('none');
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(3);
  });
});
