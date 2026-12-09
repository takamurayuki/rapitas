/**
 * github-outage — recovery and re-check (task 1731, acceptance 2/4)
 *
 * After an outage, each held PR's CI is re-proven BEFORE the normal verdict: a run that went red
 * during the outage is re-run, a run stuck in the queue is cancelled then re-run, and a head with
 * no run is re-kicked (update-branch when behind, else an empty commit). Driven through the REAL
 * watcher tick with a fake GitHub whose runs change state as gh would.
 */
import { describe, test, expect, beforeAll, beforeEach, mock } from 'bun:test';
import {
  fx,
  spies,
  installWatcherHarness,
  resetHarness,
  statusWith,
  probeOf,
  run,
} from './watcher-harness';
import type { RunInfo, StatusSummary } from '../classify';
import type { EmptyCommitResult } from '../sources';

installWatcherHarness();
// The snapshot is its own gh call; these fakes answer gh by command, so it is answered 'unknown' here.
mock.module('../../auto-merge/pr-snapshot', () => ({
  readPrSnapshot: async () => null,
  snapshotFromJson: () => null,
}));

const MIN = 60_000;
const T0 = Date.parse('2026-12-03T00:00:00Z');
const at = (m: number) => new Date(T0 + m * MIN).toISOString();
const OUTAGE = statusWith({ Actions: 'major_outage' });

interface FakePr {
  headSha: string;
  mergeState: string;
  runs: RunInfo[];
  nextConclusion: string;
  emptyCommit?: EmptyCommitResult;
  keepEmpty?: boolean;
}

let watcher: { tick: () => Promise<void> };
let gate: typeof import('../gate');
let state: typeof import('../state');
let clock = T0;
let status: StatusSummary | null = null;
let prs = new Map<number, FakePr>();
let calls: string[] = [];
let rerunRejects = 0;
let probeFails = false;
let nextRunId = 900;

function findRun(id: number): RunInfo | undefined {
  for (const p of prs.values()) {
    const r = p.runs.find((x) => x.databaseId === id);
    if (r) return r;
  }
  return undefined;
}

function freshHead(pr: FakePr, sha: string): void {
  pr.headSha = sha;
  pr.runs = [run(nextRunId++, { createdAt: new Date(clock).toISOString() })];
}

beforeAll(async () => {
  watcher = (await import('../../auto-merge-watcher')).AutoMergeWatcher.getInstance();
  gate = await import('../gate');
  state = await import('../state');
});

beforeEach(() => {
  resetHarness();
  state._resetGithubOutageStateForTests();
  clock = T0;
  status = OUTAGE;
  prs = new Map();
  calls = [];
  rerunRejects = 0;
  probeFails = false;
  spies.handleCiFailure.mockImplementation(async () => {
    calls.push('handleCiFailure');
  });
  spies.handleGreenPr.mockImplementation(async () => {
    calls.push('handleGreenPr');
  });
  gate._setGithubOutageDepsForTests({
    now: () => clock,
    fetchStatus: async () => status,
    probePr: async (_cwd, n) => {
      const p = prs.get(n);
      if (!p || probeFails) return null;
      return probeOf({
        headSha: p.headSha,
        mergeStateStatus: p.mergeState,
        requiredRuns: { 'test-lint.yml': p.runs.map((r) => ({ ...r })) },
        anyRunCount: p.runs.length,
      });
    },
    rerun: async (_cwd, id) => {
      calls.push(`rerun:${id}`);
      const r = findRun(id);
      if (rerunRejects > 0 || !r || r.status !== 'completed') {
        rerunRejects = Math.max(0, rerunRejects - 1);
        return false;
      }
      const owner = [...prs.values()].find((p) => p.runs.includes(r));
      Object.assign(r, {
        attempt: (r.attempt ?? 1) + 1,
        conclusion: owner?.nextConclusion ?? 'success',
      });
      return true;
    },
    cancel: async (_cwd, id) => {
      calls.push(`cancel:${id}`);
      const r = findRun(id);
      if (r) Object.assign(r, { status: 'completed', conclusion: 'cancelled' });
      return true;
    },
    updateBranch: async (_cwd, n) => {
      calls.push(`updateBranch:${n}`);
      freshHead(prs.get(n)!, 'sha-updated');
      return true;
    },
    createEmptyCommit: async (_cwd, ref, parent, message) => {
      calls.push(`emptyCommit:${ref}:${parent}:${message}`);
      const p = [...prs.values()].find((x) => x.headSha === parent)!;
      if (p.emptyCommit) return p.emptyCommit;
      freshHead(p, 'sha-empty');
      if (p.keepEmpty) {
        p.headSha = `${parent}-next`;
        p.runs = [];
      }
      return { ok: true, sha: 'sha-empty' };
    },
  });
});

function addPr(taskId: number, prNumber: number, pr: Partial<FakePr>): FakePr {
  const full: FakePr = {
    headSha: 'sha1',
    mergeState: 'BLOCKED',
    runs: [],
    nextConclusion: 'success',
    ...pr,
  };
  prs.set(prNumber, full);
  fx.tasks.push({ taskId, prNumber });
  return full;
}

/** Mirror the fake runs into the watcher's check verdict, then tick at minute m. */
async function tickAt(m: number, opts: { keepChecks?: boolean } = {}): Promise<void> {
  clock = T0 + m * MIN;
  if (!opts.keepChecks) {
    for (const [n, p] of prs) {
      const r = p.runs[0];
      fx.checks.set(
        n,
        !r || r.status !== 'completed'
          ? 'pending'
          : ['success', 'skipped'].includes(r.conclusion ?? '')
            ? 'pass'
            : 'fail',
      );
    }
  }
  await watcher.tick();
}

/** Outage over ticks 0 and 10, then two operational ticks at 60 and 61 (recovery). */
async function outageThenRecover(): Promise<void> {
  await tickAt(0);
  await tickAt(10);
  status = statusWith();
  await tickAt(60);
  await tickAt(61);
}

describe('recovery re-runs before the normal verdict', () => {
  test('a run that went red during the outage is re-run, then the green PR merges', async () => {
    addPr(51, 501, { runs: [run(5, { conclusion: 'failure', createdAt: at(10) })] });
    await outageThenRecover();
    expect(calls).toEqual(['rerun:5']);
    expect(state.getGithubOutageSnapshot().waiting[0]?.phase).toBe('rechecking');
    await tickAt(62);
    expect(calls).toEqual(['rerun:5', 'handleGreenPr']);
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
    expect(state.getGithubOutageSnapshot().waiting).toEqual([]);
  });

  test('re-run red again → the normal verdict (ci_repair entry) runs', async () => {
    addPr(52, 502, {
      runs: [run(6, { conclusion: 'failure', createdAt: at(5) })],
      nextConclusion: 'failure',
    });
    await outageThenRecover();
    await tickAt(62);
    expect(calls).toEqual(['rerun:6', 'handleCiFailure']);
  });

  test('red BEFORE the outage is not re-run: straight to the normal verdict', async () => {
    addPr(53, 503, { runs: [run(7, { conclusion: 'failure', createdAt: at(-60) })] });
    await outageThenRecover();
    expect(calls).toEqual(['handleCiFailure']);
  });

  test('a run left queued with no job is cancelled, re-run (retried after a refusal), then merged', async () => {
    addPr(54, 504, {
      runs: [run(8, { status: 'queued', conclusion: null, createdAt: at(57), jobCount: 0 })],
    });
    await outageThenRecover();
    expect(calls).toEqual(['cancel:8']);
    rerunRejects = 1;
    await tickAt(62);
    await tickAt(63);
    expect(calls).toEqual(['cancel:8', 'rerun:8', 'rerun:8']);
    await tickAt(64);
    expect(calls.at(-1)).toBe('handleGreenPr');
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
  });
});

describe('a head with no run (d2=A)', () => {
  async function withHistoryThenEmptyHead(mergeState: string): Promise<FakePr> {
    status = statusWith();
    const pr = addPr(55, 505, {
      headSha: 'sha0',
      runs: [run(9, { status: 'in_progress', conclusion: null })],
    });
    await tickAt(0);
    await tickAt(6); // a run was seen on this PR: it has a run history
    Object.assign(pr, { headSha: 'sha1', runs: [], mergeState });
    status = OUTAGE;
    await tickAt(10);
    status = statusWith();
    await tickAt(60);
    await tickAt(61);
    return pr;
  }

  test('BEHIND → update-branch, then the new head runs and the PR merges', async () => {
    await withHistoryThenEmptyHead('BEHIND');
    expect(calls).toEqual(['updateBranch:505']);
    await tickAt(62);
    expect(calls).toEqual(['updateBranch:505', 'handleGreenPr']);
  });

  test('not behind → one empty commit on the same parent, fast-forward only', async () => {
    await withHistoryThenEmptyHead('BLOCKED');
    expect(calls).toEqual([
      'emptyCommit:feature/x:sha1:chore(ci): re-trigger CI after GitHub outage (task #55)',
    ]);
    await tickAt(62);
    expect(calls.at(-1)).toBe('handleGreenPr');
  });

  test('a lost fast-forward (422) is not retried: one empty commit only', async () => {
    status = statusWith();
    const pr = addPr(56, 506, {
      headSha: 'sha0',
      runs: [run(10, { status: 'in_progress', conclusion: null })],
    });
    await tickAt(0);
    await tickAt(6);
    Object.assign(pr, { headSha: 'sha1', runs: [], emptyCommit: { ok: false, moved: true } });
    status = OUTAGE;
    await tickAt(10);
    status = statusWith();
    for (const m of [60, 61, 62, 63, 64]) await tickAt(m);
    expect(calls.filter((c) => c.startsWith('emptyCommit'))).toHaveLength(1);
  });
});

describe('the waiting clock restarts at the end of the re-check', () => {
  test('after a 12-hour outage the CI timeout counts from the re-check, not from before', async () => {
    addPr(57, 507, { runs: [run(11, { createdAt: at(-5) })] });
    await tickAt(0);
    status = statusWith();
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
    probeFails = true;
    calls = [];
    await tickAt(61 + 60);
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
    await tickAt(61 + 91);
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(1);
  });
});

describe('障害の再発と期間単位の上限', () => {
  test.each(['success', 'failure'])(
    '確かめ直し中の再発では %s でも通常判定に進まない',
    async (conclusion) => {
      addPr(70, 700, {
        runs: [run(70, { conclusion: 'failure', createdAt: at(10) })],
        nextConclusion: conclusion,
      });
      await outageThenRecover();
      expect(calls).toEqual(['rerun:70']);
      status = OUTAGE;
      await tickAt(62);
      await tickAt(63);
      expect(spies.handleGreenPr).toHaveBeenCalledTimes(0);
      expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
      expect(state.getGithubOutageSnapshot().waiting[0]?.phase).toBe('held');
      status = statusWith();
      await tickAt(64);
      await tickAt(65);
      await tickAt(66);
      expect(
        conclusion === 'success' ? spies.handleGreenPr : spies.handleCiFailure,
      ).toHaveBeenCalled();
    },
  );

  test('head が変わっても同じ期間では起こし直しは2回まで', async () => {
    status = statusWith();
    addPr(71, 701, { keepEmpty: true });
    addPr(72, 702, { runs: [run(72, { status: 'in_progress', conclusion: null })] });
    const episodes = new Set<string>();
    for (let m = 0; m <= 180; m += 6) {
      await tickAt(m);
      const id = state.getOutageState().episode?.id;
      if (id) episodes.add(id);
    }
    expect(episodes.size).toBe(1);
    expect(calls.filter((c) => c.startsWith('emptyCommit'))).toHaveLength(2);
    expect(state.getGithubOutageSnapshot().kind).toBe('none');
  });

  test.each([false, true])(
    '疑いの上限除外は実障害を通過しない（復旧済み=%s）',
    async (recovered) => {
      status = statusWith();
      const pr = addPr(73, 703, { emptyCommit: { ok: true, sha: 'noop' } });
      addPr(74, 704, { runs: [run(74, { status: 'in_progress', conclusion: null })] });
      for (let m = 0; m <= (recovered ? 90 : 78); m += 6) await tickAt(m);
      expect(state.getOutageState().prs['73#703']?.excluded).toBe('nudge_cap');
      pr.runs = [run(73, { conclusion: 'failure', createdAt: at(95) })];
      status = OUTAGE;
      spies.handleCiFailure.mockClear();
      await tickAt(96);
      expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
      expect(state.getGithubOutageSnapshot().waiting.some((w) => w.taskId === 73)).toBe(true);
    },
  );
});

describe('suspicion that the status page does not report', () => {
  test.each([false, true])(
    '前の期間の上限除外は次の疑いに持ち越さない（head変更=%s）',
    async (changedHead) => {
      status = statusWith();
      const pr = addPr(73, 703, { emptyCommit: { ok: true, sha: 'noop' } });
      addPr(74, 704, { runs: [run(74, { status: 'in_progress', conclusion: null })] });
      for (let m = 0; m <= 78; m += 6) await tickAt(m);
      const firstEpisode = state.getOutageState().episode?.id;
      expect(firstEpisode).toBeDefined();
      expect(state.getOutageState().prs['73#703']?.excluded).toBe('nudge_cap');
      await tickAt(84);
      await tickAt(90);
      expect(state.getGithubOutageSnapshot().kind).toBe('none');
      expect(calls.filter((c) => c.startsWith('emptyCommit'))).toHaveLength(2);
      if (changedHead) pr.headSha = 'sha-second-episode';
      pr.runs = [run(73, { conclusion: 'failure', createdAt: at(95) })];
      addPr(75, 705, {
        runs: [run(75, { status: 'queued', conclusion: null, createdAt: at(70), jobCount: 0 })],
      });
      await tickAt(96); // 新しい候補を次の周回の観測対象にする。
      spies.handleCiFailure.mockClear();
      for (const m of [102, 103]) {
        await tickAt(m);
        expect(state.getGithubOutageSnapshot().kind).toBe('suspected');
        expect(state.getOutageState().episode?.id).not.toBe(firstEpisode);
        expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
        expect(state.getGithubOutageSnapshot().waiting.some((w) => w.taskId === 73)).toBe(true);
      }
    },
  );

  test('a run left stuck after the status page turns operational is re-kicked, then the PR merges', async () => {
    addPr(59, 509, {
      runs: [run(13, { status: 'queued', conclusion: null, createdAt: at(5), jobCount: 0 })],
    });
    await tickAt(0); // outage
    status = statusWith();
    await tickAt(60); // operational, but the run is still stuck → suspected (same episode)
    expect(state.getGithubOutageSnapshot().kind).toBe('suspected');
    expect(calls).toEqual(['cancel:13']);
    await tickAt(66); // the cancel landed → the gate re-runs it → the symptom is gone
    expect(calls).toEqual(['cancel:13', 'rerun:13']);
    await tickAt(67); // second `none` → recovered → re-checked → green
    expect(state.getGithubOutageSnapshot().kind).toBe('none');
    expect(calls.at(-1)).toBe('handleGreenPr');
    expect(spies.handleCiFailure).toHaveBeenCalledTimes(0);
  });

  test('a PR that stays empty after two re-kicks is taken out and the suspicion ends', async () => {
    status = statusWith();
    addPr(60, 600, { runs: [] }); // never gets a run, even after re-kicks
    prs.get(600)!.emptyCommit = { ok: true, sha: 'noop' };
    const b = addPr(61, 601, { runs: [run(14, { status: 'in_progress', conclusion: null })] });
    const ciFailuresAt: number[] = [];
    spies.handleCiFailure.mockImplementation(async () => {
      ciFailuresAt.push(clock);
    });
    let suspectedFrom = 0;
    for (let m = 0; m <= 150; m += 6) {
      if (m === 30)
        Object.assign(b.runs[0]!, {
          status: 'completed',
          conclusion: 'failure',
          createdAt: at(-200),
        });
      await tickAt(m);
      if (!suspectedFrom && state.getGithubOutageSnapshot().kind === 'suspected')
        suspectedFrom = clock;
    }
    expect(suspectedFrom).toBeGreaterThan(0);
    expect(calls.filter((c) => c.startsWith('emptyCommit'))).toHaveLength(2);
    expect(state.getGithubOutageSnapshot().kind).toBe('none');
    const recoveredAt = ciFailuresAt[0] ?? 0;
    expect(recoveredAt).toBeGreaterThan(suspectedFrom);
    expect(spies.handlePendingTimeout.mock.calls.length).toBeGreaterThan(0); // A judged as usual
  });

  test('a conflicting (DIRTY) PR with no run is not a symptom: processed every tick', async () => {
    status = statusWith();
    addPr(62, 602, { runs: [], mergeState: 'DIRTY' });
    addPr(63, 603, { runs: [run(15, { status: 'in_progress', conclusion: null })] });
    for (const m of [0, 6, 30]) await tickAt(m);
    expect(state.getGithubOutageSnapshot().kind).toBe('none');
    expect(spies.handlePendingTimeout).toHaveBeenCalledTimes(6);
  });
});
