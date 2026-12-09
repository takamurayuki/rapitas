/**
 * watcher-memo.test
 *
 * Proves the auto-merge watcher reuses a "waiting" verdict: no gh snapshot, checks or ratchet
 * on the second tick, one snapshot after 3 min, a full evaluation when GitHub or the local
 * conditions change, and that a merged/closed PR leaves the list on the first sighting.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../../../../config/database', () => ({ prisma: {} }));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

const { runCandidate } = await import('../run-candidate');
const { resetCandidateMemo, RECHECK_MS, FULL_REEVALUATE_MS } = await import('../candidate-memo');
const { resetOriginFetchOwner } =
  await import('../../../scheduling/origin-fetch/origin-fetch-owner');
type Cand = Parameters<typeof runCandidate>[0];
type Verdict = 'hold' | 'error' | 'clear';

const candidate = (over: Partial<Cand> = {}): Cand =>
  ({
    taskId: 7,
    taskTitle: 't',
    prNumber: 42,
    baseBranch: 'develop',
    cwd: '/repo',
    threshold: 1,
    completedAt: new Date(0),
    waitSince: null,
    mode: 'merge',
    integrationId: 3,
    repository: 'o/r',
    ...over,
  }) as Cand;

function harness(
  opts: {
    verdict?: Verdict;
    fp?: string | null;
    state?: string;
    local?: string | null;
    afterProcess?: string;
  } = {},
) {
  const h = {
    t: 1_000_000,
    verdict: opts.verdict ?? ('hold' as Verdict),
    fp: opts.fp === undefined ? 'fp-1' : opts.fp,
    state: opts.state ?? 'open',
    local: opts.local === undefined ? 'local-1' : opts.local,
    processCalls: 0,
    snapshotCalls: 0,
    repos: [] as string[],
    settled: [] as string[],
  };
  const deps = {
    now: () => h.t,
    process: async () => {
      h.processCalls++;
      if (opts.afterProcess) h.state = opts.afterProcess; // PR merged while the evaluation failed
      return h.verdict;
    },
    readSnapshot: async (_cwd: string, _pr: number, repo: string) => {
      h.snapshotCalls++;
      h.repos.push(repo);
      return h.fp === null ? null : { state: h.state, fingerprint: h.fp };
    },
    settle: async (_c: Cand, s: 'merged' | 'closed') => {
      h.settled.push(s);
      return true;
    },
    localKey: async () => h.local,
  };
  return { h, deps };
}

const blocking = new Set(['Lint']);

beforeEach(() => {
  resetCandidateMemo();
  resetOriginFetchOwner();
});

describe('runCandidate memo', () => {
  test('second tick within 3 min makes no snapshot, checks or process call', async () => {
    const { h, deps } = harness();
    await runCandidate(candidate(), blocking, deps);
    expect([h.processCalls, h.snapshotCalls]).toEqual([1, 1]);
    h.t += 60_000;
    await runCandidate(candidate(), blocking, deps);
    expect([h.processCalls, h.snapshotCalls]).toEqual([1, 1]);
  });

  test('after 3 min one snapshot is read; an equal fingerprint skips the evaluation', async () => {
    const { h, deps } = harness();
    await runCandidate(candidate(), blocking, deps);
    h.t += RECHECK_MS;
    await runCandidate(candidate(), blocking, deps);
    expect([h.processCalls, h.snapshotCalls]).toEqual([1, 2]);
    h.t += 60_000; // the touch restarted the 3-min window
    await runCandidate(candidate(), blocking, deps);
    expect(h.snapshotCalls).toBe(2);
  });

  test('CI going from pending to pass (same head) changes the fingerprint and re-evaluates', async () => {
    const { h, deps } = harness();
    await runCandidate(candidate(), blocking, deps);
    h.t += RECHECK_MS;
    h.fp = 'fp-ci-green';
    await runCandidate(candidate(), blocking, deps);
    expect(h.processCalls).toBe(2);
  });

  test('a full evaluation runs after 30 min even when the fingerprint never changed', async () => {
    const { h, deps } = harness();
    await runCandidate(candidate(), blocking, deps);
    h.t += FULL_REEVALUATE_MS;
    await runCandidate(candidate(), blocking, deps);
    expect(h.processCalls).toBe(2);
  });

  test('a local change (new transition, e.g. approval) re-evaluates inside the window', async () => {
    const { h, deps } = harness();
    await runCandidate(candidate(), blocking, deps);
    h.local = 'local-2';
    h.t += 1_000;
    await runCandidate(candidate(), blocking, deps);
    expect(h.processCalls).toBe(2);
  });

  test('a clear verdict forgets the memo', async () => {
    const { h, deps } = harness({ verdict: 'clear' });
    await runCandidate(candidate(), blocking, deps);
    await runCandidate(candidate(), blocking, deps);
    expect(h.processCalls).toBe(2);
  });

  test('without a snapshot or a local key nothing is remembered', async () => {
    const a = harness({ fp: null });
    await runCandidate(candidate(), blocking, a.deps);
    await runCandidate(candidate(), blocking, a.deps);
    expect(a.h.processCalls).toBe(2);
    resetCandidateMemo();
    const b = harness({ local: null });
    await runCandidate(candidate(), blocking, b.deps);
    await runCandidate(candidate(), blocking, b.deps);
    expect(b.h.processCalls).toBe(2);
  });

  test('past the CI timeout the evaluation always runs so the timeout is reported', async () => {
    const { h, deps } = harness();
    const old = candidate({ waitSince: new Date(h.t - 91 * 60_000) });
    await runCandidate(old, blocking, deps);
    await runCandidate(old, blocking, deps);
    expect(h.processCalls).toBe(2);
  });
});

describe('runCandidate memo keyed by repository', () => {
  test('the same task and PR number under another repository is a different candidate', async () => {
    const { h, deps } = harness();
    await runCandidate(candidate(), blocking, deps);
    await runCandidate(candidate({ repository: 'x/y' as never, integrationId: 4 }), blocking, deps);
    expect(h.processCalls).toBe(2);
  });
});

describe('runCandidate terminal PRs', () => {
  test('a merged PR is settled from the snapshot without evaluating', async () => {
    const { h, deps } = harness({ state: 'merged' });
    await runCandidate(candidate(), blocking, deps);
    expect(h.settled).toEqual(['merged']);
    expect(h.processCalls).toBe(0);
  });

  test('one failed read on a merged PR drops it at once (no 6 h wait)', async () => {
    const { h, deps } = harness({ verdict: 'error', afterProcess: 'merged' });
    await runCandidate(candidate(), blocking, deps);
    expect(h.settled).toEqual(['merged']);
    expect(h.repos).toEqual(['o/r', 'o/r']); // both reads scoped to the candidate repo
  });

  test('a failed read on a closed PR drops it as closed', async () => {
    const { h, deps } = harness({ verdict: 'error', afterProcess: 'closed' });
    await runCandidate(candidate(), blocking, deps);
    expect(h.settled).toEqual(['closed']);
  });

  test('a failed read on an open PR is retried after 3 min without trusting the memo', async () => {
    const { h, deps } = harness({ verdict: 'error' });
    await runCandidate(candidate(), blocking, deps);
    h.t += 60_000;
    await runCandidate(candidate(), blocking, deps);
    expect(h.processCalls).toBe(1);
    h.t += RECHECK_MS;
    await runCandidate(candidate(), blocking, deps);
    expect(h.processCalls).toBe(2);
  });

  test('when settling fails the PR stays a candidate', async () => {
    const { h, deps } = harness({ state: 'merged' });
    deps.settle = async () => false;
    await runCandidate(candidate(), blocking, deps);
    h.state = 'open';
    await runCandidate(candidate(), blocking, deps);
    expect(h.processCalls).toBe(1);
  });
});
