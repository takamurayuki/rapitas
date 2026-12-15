/**
 * github-outage — recovery and re-check (task 1731, acceptance 2/4)
 *
 * After an outage, each held PR's CI is re-proven BEFORE the normal verdict: a run that went red
 * during the outage is re-run, a run stuck in the queue is cancelled then re-run, and a head with
 * no run is re-kicked (update-branch when behind, else an empty commit). Driven through the REAL
 * watcher tick with a fake GitHub whose runs change state as gh would.
 */
import { describe, test, expect, beforeAll, beforeEach } from 'bun:test';
import { fx, spies, statusWith, run } from './watcher-harness';
import {
  loadRecoveryModules,
  resetRecoveryWorld,
  w,
  MIN,
  T0,
  at,
  OUTAGE,
  addPr,
  tickAt,
  outageThenRecover,
} from './recovery.test-support';

beforeAll(loadRecoveryModules);
beforeEach(resetRecoveryWorld);

describe('recovery re-runs before the normal verdict', () => {
  test('a run that went red during the outage is re-run, then the green PR merges', async () => {
    addPr(51, 501, { runs: [run(5, { conclusion: 'failure', createdAt: at(10) })] });
    await outageThenRecover();
    expect(w.calls).toEqual(['rerun:5']);
    expect(w.state.getGithubOutageSnapshot().waiting[0]?.phase).toBe('rechecking');
    await tickAt(62);
    expect(w.calls).toEqual(['rerun:5', 'handleGreenPr']);
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
    expect(w.state.getGithubOutageSnapshot().waiting).toEqual([]);
  });

  test('re-run red again → the normal verdict (ci_repair entry) runs', async () => {
    addPr(52, 502, {
      runs: [run(6, { conclusion: 'failure', createdAt: at(5) })],
      nextConclusion: 'failure',
    });
    await outageThenRecover();
    await tickAt(62);
    expect(w.calls).toEqual(['rerun:6', 'handleCiFailure']);
  });

  test('red BEFORE the outage is not re-run: straight to the normal verdict', async () => {
    addPr(53, 503, { runs: [run(7, { conclusion: 'failure', createdAt: at(-60) })] });
    await outageThenRecover();
    expect(w.calls).toEqual(['handleCiFailure']);
  });

  test('a run left queued with no job is cancelled, re-run (retried after a refusal), then merged', async () => {
    addPr(54, 504, {
      runs: [run(8, { status: 'queued', conclusion: null, createdAt: at(57), jobCount: 0 })],
    });
    await outageThenRecover();
    expect(w.calls).toEqual(['cancel:8']);
    w.rerunRejects = 1;
    await tickAt(62);
    await tickAt(63);
    expect(w.calls).toEqual(['cancel:8', 'rerun:8', 'rerun:8']);
    await tickAt(64);
    expect(w.calls.at(-1)).toBe('handleGreenPr');
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
  });
});

describe('a head with no run (d2=A)', () => {
  async function withHistoryThenEmptyHead(mergeState: string): Promise<FakePr> {
    w.status = statusWith();
    const pr = addPr(55, 505, {
      headSha: 'sha0',
      runs: [run(9, { status: 'in_progress', conclusion: null })],
    });
    await tickAt(0);
    await tickAt(6); // a run was seen on this PR: it has a run history
    Object.assign(pr, { headSha: 'sha1', runs: [], mergeState });
    w.status = OUTAGE;
    await tickAt(10);
    w.status = statusWith();
    await tickAt(60);
    await tickAt(61);
    return pr;
  }

  test('BEHIND → update-branch, then the new head runs and the PR merges', async () => {
    await withHistoryThenEmptyHead('BEHIND');
    expect(w.calls).toEqual(['updateBranch:505']);
    await tickAt(62);
    expect(w.calls).toEqual(['updateBranch:505', 'handleGreenPr']);
  });

  test('not behind → one empty commit on the same parent, fast-forward only', async () => {
    await withHistoryThenEmptyHead('BLOCKED');
    expect(w.calls).toEqual([
      'emptyCommit:feature/x:sha1:chore(ci): re-trigger CI after GitHub outage (task #55)',
    ]);
    await tickAt(62);
    expect(w.calls.at(-1)).toBe('handleGreenPr');
  });

  test('a lost fast-forward (422) is not retried: one empty commit only', async () => {
    w.status = statusWith();
    const pr = addPr(56, 506, {
      headSha: 'sha0',
      runs: [run(10, { status: 'in_progress', conclusion: null })],
    });
    await tickAt(0);
    await tickAt(6);
    Object.assign(pr, { headSha: 'sha1', runs: [], emptyCommit: { ok: false, moved: true } });
    w.status = OUTAGE;
    await tickAt(10);
    w.status = statusWith();
    for (const m of [60, 61, 62, 63, 64]) await tickAt(m);
    expect(w.calls.filter((c) => c.startsWith('emptyCommit'))).toHaveLength(1);
  });
});

describe('the waiting w.clock restarts at the end of the re-check', () => {
  test('after a 12-hour outage the CI timeout counts from the re-check, not from before', async () => {
    addPr(57, 507, { runs: [run(11, { createdAt: at(-5) })] });
    await tickAt(0);
    w.status = statusWith();
    await tickAt(12 * 60 + 5);
    fx.checks.set(507, 'pending');
    await tickAt(12 * 60 + 6, { keepChecks: true });
    expect(spies.handlePendingTimeout).toHaveBeenCalledTimes(1);
    const c = spies.handlePendingTimeout.mock.calls[0]?.[0] as { waitSince: Date };
    expect(c.waitSince.getTime()).toBe(T0 + (12 * 60 + 6) * MIN);
    await tickAt(12 * 60 + 7, { keepChecks: true });
    const next = spies.handlePendingTimeout.mock.calls[1]?.[0] as { waitSince: Date };
    expect(next.waitSince.getTime()).toBe(c.waitSince.getTime());
  });

  test('a re-check that cannot read GitHub gives up after 90 minutes and returns to the normal verdict', async () => {
    addPr(58, 508, {
      runs: [run(12, { conclusion: 'failure', createdAt: at(5) })],
      nextConclusion: 'failure',
    });
    await outageThenRecover();
    w.probeFails = true;
    w.calls = [];
    await tickAt(61 + 60);
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
    await tickAt(61 + 91);
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(1);
  });
});
