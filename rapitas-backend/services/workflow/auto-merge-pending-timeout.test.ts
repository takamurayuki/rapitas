/**
 * auto-merge-pending-timeout tests
 *
 * A PR that is no longer open on GitHub must not be reported as a CI timeout.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';
import {
  handlePendingTimeout,
  PENDING_TIMEOUT_MS,
  type PendingTimeoutDeps,
} from './auto-merge-pending-timeout';
import { resetHeadWatchForTests } from './auto-merge-head-watch';
import type { Candidate } from './auto-merge-candidates';

const NOW = 1_800_000_000_000;

function candidate(waitedMs: number): Candidate {
  return {
    taskId: 1528,
    taskTitle: 't',
    prNumber: 26,
    baseBranch: 'develop',
    cwd: 'C:/repo',
    threshold: 0,
    completedAt: new Date(NOW - waitedMs),
    mode: 'merge',
    integrationId: 1,
    repository: 'owner/repo1' as Candidate['repository'],
  };
}

function deps(prState: string | null): Omit<
  PendingTimeoutDeps,
  'readWaitProbe' | 'readConflictFiledAt'
> &
  Partial<Pick<PendingTimeoutDeps, 'readWaitProbe' | 'readConflictFiledAt'>> & {
    mark: ReturnType<typeof mock>;
    notify: ReturnType<typeof mock>;
    settle: ReturnType<typeof mock>;
  } {
  return {
    now: () => NOW,
    readPrState: mock(() => Promise.resolve(prState)),
    settle: mock(() => Promise.resolve(true)),
    mark: mock(() => Promise.resolve()),
    notify: mock(() => Promise.resolve()),
  };
}

// 2026-11-22: trendline task 1528's PR #26 was merged by hand. The local PR
// row stayed 'open' (the reconciler re-asks GitHub at most every 6 h), so the
// watcher kept treating it as a candidate whose CI never finished and recorded
// "auto_merge_blocked: ci timeout" with a timeout notification three times.
describe('handlePendingTimeout', () => {
  it('waits silently inside the timeout window, without asking GitHub', async () => {
    const d = deps('open');
    expect(await handlePendingTimeout(candidate(PENDING_TIMEOUT_MS - 1), d)).toBe('waiting');
    expect(d.readPrState).not.toHaveBeenCalled();
    expect(d.mark).not.toHaveBeenCalled();
  });

  it('syncs a PR merged outside the app instead of declaring a CI timeout', async () => {
    const d = deps('merged');
    expect(await handlePendingTimeout(candidate(PENDING_TIMEOUT_MS + 1), d)).toBe('settled');
    expect(d.settle).toHaveBeenCalledWith(expect.anything(), 'merged');
    expect(d.mark).not.toHaveBeenCalled();
    expect(d.notify).not.toHaveBeenCalled();
  });

  it('syncs a PR closed outside the app the same way', async () => {
    const d = deps('closed');
    expect(await handlePendingTimeout(candidate(PENDING_TIMEOUT_MS + 1), d)).toBe('settled');
    expect(d.settle).toHaveBeenCalledWith(expect.anything(), 'closed');
    expect(d.notify).not.toHaveBeenCalled();
  });

  it('keeps waiting, with no timeout record, when settling a merged PR fails', async () => {
    const d = deps('merged');
    d.settle = mock(() => Promise.resolve(false));
    expect(await handlePendingTimeout(candidate(PENDING_TIMEOUT_MS + 1), d)).toBe('waiting');
    expect(d.mark).not.toHaveBeenCalled();
    expect(d.notify).not.toHaveBeenCalled();
  });

  it('declares the timeout for a PR that is still open', async () => {
    const d = deps('open');
    expect(await handlePendingTimeout(candidate(PENDING_TIMEOUT_MS + 1), d)).toBe('timed_out');
    expect(d.mark).toHaveBeenCalledWith(1528, 'auto_merge_blocked', 'ci timeout');
    expect(d.notify).toHaveBeenCalledTimes(1);
    expect(d.settle).not.toHaveBeenCalled();
  });

  it('adds what the wait was for to the record', async () => {
    const d = deps('open');
    await handlePendingTimeout(candidate(PENDING_TIMEOUT_MS + 1), d, 'held: risk_hold: x');
    expect(d.mark).toHaveBeenCalledWith(
      1528,
      'auto_merge_blocked',
      'ci timeout (held: risk_hold: x)',
    );
  });

  it('still declares the timeout when GitHub cannot be read', async () => {
    const d = deps(null);
    expect(await handlePendingTimeout(candidate(PENDING_TIMEOUT_MS + 1), d)).toBe('timed_out');
    expect(d.mark).toHaveBeenCalledTimes(1);
  });
});

// 2026-12-08, task 1654 (PR #2029): the wait started 18:28:19, a conflict task
// was filed 18:28:50, its push landed 20:10:14, and the watcher recorded
// "ci timeout" at 20:14:39 — four minutes into a fresh CI run.
describe('handlePendingTimeout after a conflict push', () => {
  beforeEach(resetHeadWatchForTests);
  const T = (hhmmss: string) => Date.parse(`2026-12-08T${hhmmss}+09:00`);
  const MIN = 60 * 1000;

  function probeDeps(
    probe: {
      state?: string;
      mergeState?: string | null;
      head?: number | null;
      sha?: string | null;
    } | null,
    now: number,
    conflictFiledAt: number | null,
  ) {
    const d = deps('open');
    d.now = () => now;
    d.readWaitProbe = mock(() =>
      Promise.resolve(
        probe && {
          state: probe.state ?? 'open',
          mergeState: probe.mergeState ?? 'BLOCKED',
          headCommittedAt: probe.head ?? null,
          headSha: probe.sha ?? null,
        },
      ),
    );
    d.readConflictFiledAt = mock(() => Promise.resolve(conflictFiledAt));
    return d;
  }
  const c1654 = (): Candidate => ({ ...candidate(0), completedAt: new Date(T('18:28:19')) });

  it('tick: new head after the conflict push restarts the window (1654)', async () => {
    const d = probeDeps({ head: T('20:10:14') }, T('20:14:39'), T('18:28:50'));
    expect(await handlePendingTimeout(c1654(), d)).toBe('waiting');
    expect(d.mark).not.toHaveBeenCalled();
    expect(d.notify).not.toHaveBeenCalled();
  });

  it('restarts the window from the new head commit (exact edge)', async () => {
    const head = T('20:10:14');
    const at = (ms: number) => probeDeps({ head }, head + ms, null);
    expect(await handlePendingTimeout(c1654(), at(90 * MIN))).toBe('waiting');
    const late = at(90 * MIN + 1);
    expect(await handlePendingTimeout(c1654(), late)).toBe('timed_out');
    expect(late.mark).toHaveBeenCalledTimes(1);
  });

  it('keeps the old result when the head never changed', async () => {
    const d = probeDeps({ head: T('18:00:00') }, T('20:14:39'), null);
    expect(await handlePendingTimeout(c1654(), d)).toBe('timed_out');
    expect(d.notify).toHaveBeenCalledTimes(1);
  });

  it('ignores a missing, older-than-since or future head commit date', async () => {
    for (const head of [null, T('18:00:00'), T('23:00:00')]) {
      const d = probeDeps({ head }, T('20:14:39'), null);
      expect(await handlePendingTimeout(c1654(), d)).toBe('timed_out');
    }
  });

  it('suppresses DIRTY up to the cap then times out', async () => {
    const filed = T('18:28:50');
    const at = (ms: number) => probeDeps({ mergeState: 'DIRTY' }, filed + ms, filed);
    const six = 6 * 60 * MIN;
    expect(await handlePendingTimeout(c1654(), at(six))).toBe('waiting');
    expect(await handlePendingTimeout(c1654(), at(six + 1))).toBe('timed_out');
  });

  it('suppresses UNKNOWN up to the cap then times out', async () => {
    const filed = T('20:00:00'); // late enough that the 90 min window has passed at +30 min
    const at = (ms: number) => probeDeps({ mergeState: 'UNKNOWN' }, filed + ms, filed);
    expect(await handlePendingTimeout(c1654(), at(30 * MIN))).toBe('waiting');
    expect(await handlePendingTimeout(c1654(), at(30 * MIN + 1))).toBe('timed_out');
  });

  it('does not suppress DIRTY without a conflict record', async () => {
    const d = probeDeps({ mergeState: 'DIRTY' }, T('20:14:39'), null);
    expect(await handlePendingTimeout(c1654(), d)).toBe('timed_out');
  });

  it('asks for conflict records only after the wait began', async () => {
    const d = probeDeps({}, T('20:14:39'), null);
    await handlePendingTimeout(c1654(), d);
    expect(d.readConflictFiledAt).toHaveBeenCalledWith(1528, T('18:28:19'));
  });

  it('reads GitHub at most once when the probe fails', async () => {
    const d = probeDeps(null, T('20:14:39'), T('18:28:50'));
    expect(await handlePendingTimeout(c1654(), d)).toBe('timed_out');
    expect(d.readWaitProbe).toHaveBeenCalledTimes(1);
    expect(d.readPrState).not.toHaveBeenCalled();
  });

  it('uses only the injected readPrState and never the probe (legacy contract)', async () => {
    const d = deps('open');
    d.now = () => T('20:14:39');
    expect(await handlePendingTimeout(c1654(), d)).toBe('timed_out');
    expect(d.readPrState).toHaveBeenCalledTimes(1);
  });

  // F1: the conflict fix was committed long ago (rebase keeps old dates) but pushed at 20:10.
  it('restarts the window on a head sha change even with an old commit date', async () => {
    const old = T('17:00:00');
    const dirty = probeDeps(
      { mergeState: 'DIRTY', head: old, sha: 'A' },
      T('20:05:00'),
      T('18:28:50'),
    );
    expect(await handlePendingTimeout(c1654(), dirty)).toBe('waiting');
    const pushed = probeDeps({ head: old, sha: 'B' }, T('20:14:39'), T('18:28:50'));
    expect(await handlePendingTimeout(c1654(), pushed)).toBe('waiting');
    expect(pushed.mark).not.toHaveBeenCalled();
    expect(pushed.notify).not.toHaveBeenCalled();
  });

  it('waits 90 minutes from the observed head change, then times out', async () => {
    const old = T('17:00:00');
    await handlePendingTimeout(
      c1654(),
      probeDeps({ mergeState: 'DIRTY', head: old, sha: 'A' }, T('20:05:00'), T('18:28:50')),
    );
    const changeAt = T('20:14:39');
    await handlePendingTimeout(c1654(), probeDeps({ head: old, sha: 'B' }, changeAt, null));
    const edge = probeDeps({ head: old, sha: 'B' }, changeAt + 90 * MIN, null);
    expect(await handlePendingTimeout(c1654(), edge)).toBe('waiting');
    const past = probeDeps({ head: old, sha: 'B' }, changeAt + 90 * MIN + 1, null);
    expect(await handlePendingTimeout(c1654(), past)).toBe('timed_out');
  });

  it('keeps timing out while the head sha is unchanged', async () => {
    await handlePendingTimeout(c1654(), probeDeps({ head: null, sha: 'A' }, T('20:00:00'), null));
    const d = probeDeps({ head: null, sha: 'A' }, T('20:14:39'), null);
    expect(await handlePendingTimeout(c1654(), d)).toBe('timed_out');
    expect(d.mark).toHaveBeenCalledTimes(1);
  });

  it('applies the precedence table on equal timestamps', async () => {
    const t = T('20:14:39');
    const d = probeDeps({ mergeState: 'UNKNOWN', head: null, sha: 'A' }, t, t);
    expect(await handlePendingTimeout(c1654(), d)).toBe('waiting');
  });

  it('settles a merged PR before any suppression', async () => {
    const d = probeDeps({ state: 'merged', mergeState: 'DIRTY' }, T('20:14:39'), T('18:28:50'));
    expect(await handlePendingTimeout(c1654(), d)).toBe('settled');
    expect(d.mark).not.toHaveBeenCalled();
  });

  it('reads GitHub once past the window and never inside it', async () => {
    const inside = probeDeps({}, T('18:28:19') + 90 * MIN, null);
    await handlePendingTimeout(c1654(), inside);
    expect(inside.readWaitProbe).not.toHaveBeenCalled();
    const past = probeDeps({}, T('18:28:19') + 90 * MIN + 1, null);
    await handlePendingTimeout(c1654(), past);
    expect(past.readWaitProbe).toHaveBeenCalledTimes(1);
    expect(past.readPrState).not.toHaveBeenCalled();
  });

  it('does not mark twice while suppressed', async () => {
    const d = probeDeps({ mergeState: 'DIRTY' }, T('20:14:39'), T('18:28:50'));
    await handlePendingTimeout(c1654(), d);
    await handlePendingTimeout(c1654(), d);
    expect(d.mark).not.toHaveBeenCalled();
  });
});
