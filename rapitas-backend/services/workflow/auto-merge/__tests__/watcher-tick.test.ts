/**
 * watcher-tick.test
 *
 * Drives the REAL AutoMergeWatcher.tick → runCandidate → processCandidate with a fake GitHub:
 * a PR that is held (waiting on CI) is evaluated once, and the next ticks inside the re-check
 * window make no gh read and no ratchet run. A held PR's own hold record must not defeat that.
 */
import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  fx,
  spies,
  installWatcherHarness,
  resetHarness,
} from '../../github-outage/__tests__/watcher-harness';

import { RECHECK_MS } from '../candidate-memo';
import { onAutoRunWake, resetAutoRunWake } from '../../auto-run/wake/auto-run-wake';

installWatcherHarness();

let gate: typeof import('../../github-outage/gate');
let outageState: typeof import('../../github-outage/state');

type Watcher = { tick: () => Promise<void> };
let watcher: Watcher;

beforeAll(async () => {
  watcher = (await import('../../auto-merge-watcher')).AutoMergeWatcher.getInstance();
  gate = await import('../../github-outage/gate');
  outageState = await import('../../github-outage/state');
});

beforeEach(() => {
  resetHarness();
  outageState._resetGithubOutageStateForTests();
  fx.tasks = [{ taskId: 61, prNumber: 601 }];
  fx.completedAt = new Date(); // inside the CI timeout window, so the memo may apply
  spies.readPrSnapshot.mockImplementation(async () => ({ state: 'open', fingerprint: 'fp-1' }));
});

describe('real tick memo', () => {
  test('a PR waiting on CI: the 2nd tick makes no check read, no snapshot, no ratchet', async () => {
    fx.checks.set(601, 'pending');
    await watcher.tick();
    const first = [
      spies.readPrChecks.mock.calls.length,
      spies.readPrSnapshot.mock.calls.length,
      spies.handlePendingTimeout.mock.calls.length,
    ];
    expect(first).toEqual([1, 1, 1]);
    await watcher.tick();
    expect(spies.readPrChecks.mock.calls.length).toBe(1);
    expect(spies.readPrSnapshot.mock.calls.length).toBe(1);
    expect(spies.evaluatePreMergeGate.mock.calls.length).toBe(0);
  });

  test('a green PR whose merge is held (verifier / risk hold) is not re-run by the next tick', async () => {
    fx.checks.set(601, 'pass');
    spies.handleGreenPr.mockImplementation(async () => 'hold');
    await watcher.tick();
    expect(spies.evaluatePreMergeGate.mock.calls.length).toBe(1);
    await watcher.tick();
    expect(spies.evaluatePreMergeGate.mock.calls.length).toBe(1);
    expect(spies.handleGreenPr.mock.calls.length).toBe(1);
  });

  test('a merged PR clears the memo: the next tick evaluates again', async () => {
    fx.checks.set(601, 'pass');
    spies.handleGreenPr.mockImplementation(async () => 'completed');
    await watcher.tick();
    await watcher.tick();
    expect(spies.handleGreenPr.mock.calls.length).toBe(2);
  });

  test('a failed merge step (error) is retried after the 3-minute window, not held for 30 minutes', async () => {
    fx.checks.set(601, 'pass');
    spies.handleGreenPr.mockImplementation(async () => 'error');
    const realNow = Date.now;
    let t = realNow();
    Date.now = () => t;
    try {
      await watcher.tick();
      t += RECHECK_MS + 1_000;
      await watcher.tick();
    } finally {
      Date.now = realNow;
    }
    expect(spies.handleGreenPr.mock.calls.length).toBe(2);
  });
});

describe('real tick: the outage diagnostic does not add a second gh read', () => {
  test('2nd tick inside the memo window makes no routine probe; after the window it probes again', async () => {
    let probes = 0;
    gate._setGithubOutageDepsForTests({
      now: () => Date.now(),
      fetchStatus: async () => ({ components: [], incidents: [] }) as never,
      probePr: async () => {
        probes++;
        return null;
      },
    });
    fx.checks.set(601, 'pending');
    const realNow = Date.now;
    let t = realNow();
    Date.now = () => t;
    try {
      await watcher.tick(); // evaluates, remembers the hold; candidates remembered for the next probe
      await watcher.tick(); // 2nd tick: memo fresh -> no probe
      expect(probes).toBe(0);
      t += RECHECK_MS + 1_000; // memo window over -> the routine probe resumes
      await watcher.tick();
      expect(probes).toBe(1);
    } finally {
      Date.now = realNow;
      gate._setGithubOutageDepsForTests(null);
    }
  });
});

describe('real tick: contracts with the other PR paths', () => {
  test('the general PR reconciler is told to skip every PR the watcher handles (no 2nd gh read, no settle race)', async () => {
    fx.tasks = [
      { taskId: 61, prNumber: 601 },
      { taskId: 62, prNumber: 602 },
    ];
    fx.checks.set(601, 'pending');
    fx.checks.set(602, 'pending');
    await watcher.tick();
    const deps = spies.reconcilePrStates.mock.calls[0]?.[1] as {
      excludePrs: { integrationId: number; prNumber: number }[];
    };
    expect(deps.excludePrs).toEqual([
      { integrationId: 1, prNumber: 601 },
      { integrationId: 1, prNumber: 602 },
    ]);
  });

  test('an unreadable merge state is an error: GitHub is asked again at once for a merged/closed PR', async () => {
    fx.checks.set(601, 'unknown');
    fx.mergeState = null;
    await watcher.tick();
    expect(spies.readPrSnapshot.mock.calls.length).toBe(2); // fingerprint + the post-error re-ask
  });

  test('a CI timeout (not a merge) does not announce merge_completed', async () => {
    resetAutoRunWake();
    const reasons: string[] = [];
    onAutoRunWake((r) => void reasons.push(r));
    fx.checks.set(601, 'pending');
    spies.handlePendingTimeout.mockImplementation(async () => 'timed_out');
    await watcher.tick();
    expect(reasons).toEqual([]);
    spies.handlePendingTimeout.mockImplementation(async () => 'waiting');
    resetAutoRunWake();
  });

  test('a real merge announces merge_completed once', async () => {
    resetAutoRunWake();
    const reasons: string[] = [];
    onAutoRunWake((r) => void reasons.push(r));
    fx.checks.set(601, 'pass');
    spies.handleGreenPr.mockImplementation(async () => 'completed');
    await watcher.tick();
    expect(reasons).toEqual(['merge_completed']);
    resetAutoRunWake();
  });

  test('a PR the guard refused is not excluded: the general reconciler may still sync it', async () => {
    fx.tasks = [
      { taskId: 61, prNumber: 601 },
      { taskId: 62, prNumber: 602 },
    ];
    fx.guardOk = false;
    await watcher.tick();
    const deps = spies.reconcilePrStates.mock.calls[0]?.[1] as { excludePrs: unknown[] };
    expect(deps.excludePrs).toEqual([]);
    expect(spies.readPrChecks.mock.calls.length).toBe(0); // and the watcher itself did nothing
  });

  test('PR mode completes without a merge: the verdict is clear, not merged', async () => {
    const { processCandidate } = await import('../process-candidate');
    fx.checks.set(601, 'pass');
    spies.handleGreenPr.mockImplementation(async () => 'completed');
    const base = { taskId: 61, prNumber: 601, cwd: '/r', integrationId: 1, repository: 'o/r' };
    const pr = await processCandidate({ ...base, mode: 'pr' } as never, new Set(['Lint Code']));
    const merge = await processCandidate(
      { ...base, mode: 'merge' } as never,
      new Set(['Lint Code']),
    );
    expect([pr, merge]).toEqual(['clear', 'merged']);
  });
});
