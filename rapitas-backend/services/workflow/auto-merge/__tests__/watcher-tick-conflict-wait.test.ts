/**
 * watcher-tick-conflict-wait.test
 *
 * Drives the REAL AutoMergeWatcher.tick → runCandidate → processCandidate and the REAL
 * handlePendingTimeout (loaded under a query string, because the shared watcher harness
 * replaces that module with a spy). Only gh, the conflict-record read and the notifier are
 * fake. Task 1654 (PR #2029): a conflict-fix push four minutes earlier was recorded as "ci timeout".
 */
import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  fx,
  spies,
  installWatcherHarness,
  resetHarness,
} from '../../github-outage/__tests__/watcher-harness';

installWatcherHarness();

const MIN = 60_000;
type View = { mergeStateStatus: string; headRefOid: string };
let view: View;
let ghCalls = 0;
let filedAt: number | null = null;
let realNow = Date.now;
let clock = 0;

type Watcher = { tick: () => Promise<void> };
let watcher: Watcher;
let headWatch: typeof import('../../auto-merge-head-watch');

beforeAll(async () => {
  realNow = Date.now;
  const probe = await import('../../auto-merge-pending-probe');
  headWatch = await import('../../auto-merge-head-watch');
  probe.setPrViewRunnerForTests(async () => {
    ghCalls++;
    return JSON.stringify({
      state: 'OPEN',
      mergeStateStatus: view.mergeStateStatus,
      headRefOid: view.headRefOid,
      commits: [{ committedDate: new Date(clock - 400 * MIN).toISOString() }], // rebased: old date
    });
  });
  // The real handler, with only the conflict-record read faked (the harness DB has no such table).
  const real = (await import('../../auto-merge-pending-timeout.ts?real')) as {
    handlePendingTimeout: (...a: unknown[]) => Promise<string>;
  };
  spies.handlePendingTimeout.mockImplementation(async (...a: unknown[]) => {
    const [c, deps, detail] = a as [unknown, Record<string, unknown>, string];
    return real.handlePendingTimeout(
      c,
      { ...deps, readConflictFiledAt: async () => filedAt },
      detail,
    );
  });
  watcher = (await import('../../auto-merge-watcher')).AutoMergeWatcher.getInstance();
});

beforeEach(() => {
  resetHarness();
  headWatch.resetHeadWatchForTests();
  clock = realNow();
  Date.now = () => clock;
  fx.tasks = [{ taskId: 1654, prNumber: 2029 }];
  fx.completedAt = new Date(clock - 300 * MIN); // past the window: every tick re-evaluates
  fx.checks.set(2029, 'pending');
  view = { mergeStateStatus: 'DIRTY', headRefOid: 'A' };
  ghCalls = 0;
  filedAt = clock - 290 * MIN;
  spies.readPrSnapshot.mockImplementation(async () => ({ state: 'open', fingerprint: 'fp' }));
});

const restore = () => {
  Date.now = realNow;
};
const tick = async () => {
  clock += 1000;
  await watcher.tick();
};
const blocked = () => spies.mark.mock.calls.filter((c) => c[1] === 'auto_merge_blocked').length;

describe('real tick past the CI window', () => {
  test('tick: DIRTY candidate with a conflict record is not marked, over consecutive ticks', async () => {
    try {
      await tick();
      await tick();
    } finally {
      restore();
    }
    expect(spies.handlePendingTimeout).toHaveBeenCalledTimes(2);
    expect(blocked()).toBe(0);
    expect(spies.notify).not.toHaveBeenCalled();
    expect(ghCalls).toBe(2); // one GitHub read per tick
  });

  test('tick: UNKNOWN is suppressed for 30 minutes after the conflict was filed, then times out', async () => {
    view.mergeStateStatus = 'UNKNOWN';
    try {
      filedAt = clock - 20 * MIN;
      await tick();
      expect(blocked()).toBe(0);
      filedAt = clock - 40 * MIN;
      await tick();
    } finally {
      restore();
    }
    expect(blocked()).toBe(1);
    expect(spies.notify).toHaveBeenCalledTimes(1);
  });

  test('tick: new head after the conflict push restarts the window (1654)', async () => {
    try {
      await tick(); // DIRTY, head A observed
      view = { mergeStateStatus: 'BLOCKED', headRefOid: 'B' }; // pushed; commit date is old
      await tick();
      expect(blocked()).toBe(0);
      expect(spies.notify).not.toHaveBeenCalled();
      clock += 91 * MIN; // CI never finishes after the push: times out 90 min after the change
      await tick();
    } finally {
      restore();
    }
    expect(blocked()).toBe(1);
  });

  test('tick: head unchanged past the window still times out', async () => {
    view.mergeStateStatus = 'BLOCKED';
    filedAt = null;
    try {
      await tick();
    } finally {
      restore();
    }
    expect(blocked()).toBe(1);
    expect(spies.notify).toHaveBeenCalledTimes(1);
  });

  test('tick: a conflict filing and a head change in the same millisecond still wait', async () => {
    try {
      await tick(); // DIRTY, head A
      view = { mergeStateStatus: 'UNKNOWN', headRefOid: 'B' };
      clock += 1000;
      filedAt = clock; // filed at exactly the moment the change is seen
      Date.now = () => clock;
      await watcher.tick();
    } finally {
      restore();
    }
    expect(blocked()).toBe(0);
  });

  test('tick: a pass clears the head record, so the next wait starts from a first sighting', async () => {
    try {
      await tick(); // DIRTY, head A observed
      fx.checks.set(2029, 'pass');
      spies.handleGreenPr.mockImplementation(async () => 'hold');
      await tick(); // green: record forgotten
      fx.checks.set(2029, 'pending');
      view = { mergeStateStatus: 'BLOCKED', headRefOid: 'B' };
      filedAt = null;
      await tick(); // first sighting of B: not a change, old commit date → times out
    } finally {
      restore();
    }
    expect(blocked()).toBe(1);
  });
});
