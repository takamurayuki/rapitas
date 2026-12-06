/**
 * post-merge-defect-rate.test
 *
 * Values of the aggregation and the fetchers' limit / failure handling, with
 * fake gh / git runners (no DB, no network).
 */
import { describe, expect, test } from 'bun:test';
import {
  CallBudget,
  createGhCiHistoryFetcher,
  createGitFollowUpFetcher,
  type CommandRunner,
  type MergedTask,
} from './post-merge-defect-evidence';
import { fetchMergedPopulation } from './post-merge-defect-population';
import {
  computePostMergeDefectRate,
  kindFromBranch,
  type RateDeps,
} from './post-merge-defect-rate';

const sha = (c: string): string => c.repeat(40);
const T0 = Date.parse('2026-12-01T00:00:00Z');
const at = (min: number): string => new Date(T0 + min * 60_000).toISOString();

const merge = (
  taskId: number,
  c: string,
  min: number,
  over: Partial<MergedTask> = {},
): MergedTask => ({
  taskId,
  mergedAt: at(min),
  mergeSha: sha(c),
  prNumber: 100 + taskId,
  branchName: `feature/t${taskId}-x`,
  revertSha: null,
  failureKind: null,
  cwd: '/repo',
  ...over,
});

interface Fake {
  runs: Array<{ databaseId: number; headSha: string; conclusion: string; createdAt: string }>;
  jobs?: Array<{ name: string; conclusion: string }>;
  calls: string[][];
  failAll?: boolean;
}
function fakeGh(f: Fake): CommandRunner {
  return async (args) => {
    f.calls.push(args);
    if (f.failAll) throw new Error('gh down');
    if (args[1] === 'view') return JSON.stringify({ jobs: f.jobs ?? [] });
    const commit = args.indexOf('--commit');
    const list = commit >= 0 ? f.runs.filter((r) => r.headSha === args[commit + 1]) : f.runs;
    return JSON.stringify(list);
  };
}
const run = (id: number, c: string, min: number, conclusion: string) => ({
  databaseId: id,
  headSha: sha(c),
  conclusion,
  createdAt: at(min),
});

function deps(pop: MergedTask[], f: Fake, over: Partial<RateDeps> = {}): RateDeps {
  return {
    readPopulation: async () => pop,
    fetchCiHistory: createGhCiHistoryFetcher(fakeGh(f)),
    fetchFollowUps: async () => [],
    ...over,
  };
}
const period = { from: new Date(T0), to: new Date(T0 + 86_400_000) };

describe('computePostMergeDefectRate: values', () => {
  test('counts defects, both rates and evidence per task', async () => {
    const f: Fake = {
      runs: [run(1, 'a', 0, 'success'), run(2, 'b', 10, 'failure'), run(3, 'c', 20, 'success')],
      jobs: [{ name: 'unit', conclusion: 'failure' }],
      calls: [],
    };
    const pop = [merge(1, 'a', 0), merge(2, 'b', 10), merge(3, 'c', 20, { revertSha: sha('f') })];
    const r = await computePostMergeDefectRate(period, deps(pop, f));
    expect(r.totals.autoMerged).toBe(3);
    // task 2: first red after a green; task 3: reverted
    expect(r.defects.map((d) => [d.taskId, d.primary]).sort()).toEqual([
      [2, 'ci_first_red'],
      [3, 'revert'],
    ]);
    const d2 = r.defects.find((d) => d.taskId === 2);
    expect(d2?.signals.find((s) => s.kind === 'ci_first_red')?.evidence).toEqual([sha('b')]);
    expect(d2?.mergeSha).toBe(sha('b'));
    expect(r.defects.find((d) => d.taskId === 3)?.signals[0].evidence).toEqual([sha('f')]);
    // task 1 has no earlier run => its (a) is undeterminable but (b)(c) are clean => not fully undeterminable
    expect(r.totals.defects).toBe(2);
    expect(r.rates.withUndeterminable).toBeCloseTo(2 / 3);
    expect(r.rates.excludingUndeterminable).toBeCloseTo(2 / 3);
    expect(r.byKind.feature).toEqual({ autoMerged: 3, defects: 2 });
  });

  test('fix commit referencing the task counts as fix_reference with its sha', async () => {
    const f: Fake = { runs: [run(1, 'a', 0, 'success'), run(2, 'b', 10, 'success')], calls: [] };
    const d = deps([merge(2, 'b', 10)], f, {
      fetchFollowUps: async () => [
        { sha: sha('9'), message: 'fix(x): repair t2 regression', committedAt: at(60) },
      ],
    });
    const r = await computePostMergeDefectRate(period, d);
    expect(r.defects[0].primary).toBe('fix_reference');
    expect(r.defects[0].signals[0].evidence).toEqual([sha('9')]);
  });

  test('empty population: zero counts and null rates (no NaN)', async () => {
    const r = await computePostMergeDefectRate(period, deps([], { runs: [], calls: [] }));
    expect(r.totals).toEqual({ autoMerged: 0, defects: 0, undeterminableTasks: 0 });
    expect(r.rates).toEqual({ withUndeterminable: null, excludingUndeterminable: null });
  });

  test('de-duplicates a re-merged task, keeping the latest merge', async () => {
    const f: Fake = { runs: [run(1, 'a', 0, 'success'), run(2, 'b', 10, 'success')], calls: [] };
    const pop = [merge(2, 'a', 0), merge(2, 'b', 10)];
    const r = await computePostMergeDefectRate(period, deps(pop, f));
    expect(r.totals.autoMerged).toBe(1);
  });

  test('a task with a clean revert signal is not undeterminable even when gh and git fail', async () => {
    const f: Fake = { runs: [], calls: [], failAll: true };
    const pop = [merge(1, 'a', 0, { revertSha: sha('f') }), merge(2, 'b', 10), merge(3, 'c', 20)];
    const r = await computePostMergeDefectRate(period, {
      ...deps(pop, f),
      fetchFollowUps: async () => null,
    });
    // task 1 reverted (defect); tasks 2, 3: (a) fetch_failed, (b) fetch_failed, (c) no PrOutcome revert but sha known => not_counted
    expect(r.totals.defects).toBe(1);
    expect(r.rates.withUndeterminable).toBeCloseTo(1 / 3);
    expect(r.totals.undeterminableTasks).toBe(0);
  });

  test('task kind comes from the branch prefix', () => {
    expect(kindFromBranch('bugfix/t1-x')).toBe('bugfix');
    expect(kindFromBranch('feature/t1-x')).toBe('feature');
    expect(kindFromBranch('hotfix/x')).toBe('other');
    expect(kindFromBranch(null)).toBe('unknown');
  });
});

describe('undeterminable counts and reasons', () => {
  test('gh failure => fetch_failed reason, never read as clean', async () => {
    const f: Fake = { runs: [], calls: [], failAll: true };
    const pop = [merge(1, 'a', 0, { mergeSha: null })];
    const r = await computePostMergeDefectRate(period, {
      ...deps(pop, f),
      fetchFollowUps: async () => null,
    });
    // mergeSha null => all three signals undeterminable
    expect(r.totals.undeterminableTasks).toBe(1);
    expect(r.rates.excludingUndeterminable).toBeNull();
    expect(r.rates.withUndeterminable).toBe(0);
    expect(r.undeterminable.byReason.fetch_failed).toBe(1);
  });

  test('gh failure on a known sha: (a) reports fetch_failed with count', async () => {
    const f: Fake = { runs: [], calls: [], failAll: true };
    const r = await computePostMergeDefectRate(period, deps([merge(1, 'a', 0)], f));
    const a = r.undeterminable.items.find((i) => i.kind === 'ci_first_red');
    expect(a?.reason).toBe('fetch_failed');
  });

  test('call limit exceeded => limit_exceeded, calls stop at the limit', async () => {
    const f: Fake = { runs: [], calls: [] };
    const pop = [merge(1, 'a', 0), merge(2, 'b', 10, { cwd: '/other' })];
    const r = await computePostMergeDefectRate(
      period,
      deps(pop, f, { limits: { maxCalls: 1, maxMs: 60_000 } }),
    );
    expect(f.calls.length).toBe(1);
    const reasons = r.undeterminable.items
      .filter((i) => i.kind === 'ci_first_red')
      .map((i) => i.reason);
    expect(reasons).toContain('limit_exceeded');
  });

  test('git log shares the call budget: no call left => limit_exceeded for (b)', async () => {
    const f: Fake = { runs: [run(1, 'a', 0, 'success')], calls: [] };
    let gitCalls = 0;
    const r = await computePostMergeDefectRate(
      period,
      deps([merge(1, 'a', 0)], f, {
        limits: { maxCalls: 1, maxMs: 60_000 },
        fetchFollowUps: async () => {
          gitCalls += 1;
          return [];
        },
      }),
    );
    expect(gitCalls).toBe(0);
    const b = r.undeterminable.items.find((i) => i.kind === 'fix_reference');
    expect(b?.reason).toBe('limit_exceeded');
  });

  test('time limit exceeded => limit_exceeded without calling gh', async () => {
    const f: Fake = { runs: [], calls: [] };
    let t = 0;
    const r = await computePostMergeDefectRate(
      period,
      deps([merge(1, 'a', 0)], f, {
        limits: { maxCalls: 100, maxMs: 1000 },
        now: () => {
          t += 5000;
          return t;
        },
      }),
    );
    expect(f.calls.length).toBe(0);
    expect(r.undeterminable.items.find((i) => i.kind === 'ci_first_red')?.reason).toBe(
      'limit_exceeded',
    );
  });

  test('non 40-hex sha => invalid_sha and gh is never called with it', async () => {
    const f: Fake = { runs: [], calls: [] };
    const r = await computePostMergeDefectRate(
      period,
      deps([merge(1, 'a', 0, { mergeSha: 'abc; rm -rf /' })], f),
    );
    expect(f.calls.length).toBe(0);
    expect(r.undeterminable.items.find((i) => i.kind === 'ci_first_red')?.reason).toBe(
      'invalid_sha',
    );
  });

  test('no repository directory => no_repo for (a) and (b)', async () => {
    const f: Fake = { runs: [], calls: [] };
    const r = await computePostMergeDefectRate(period, deps([merge(1, 'a', 0, { cwd: null })], f));
    expect(f.calls.length).toBe(0);
    expect(r.undeterminable.byReason.no_repo).toBe(2);
  });
});

describe('fetchers', () => {
  test('a red run whose jobs cannot be read is not judged', async () => {
    const f: Fake = { runs: [run(1, 'a', 0, 'success'), run(2, 'b', 10, 'failure')], calls: [] };
    const base = fakeGh(f);
    const runner: CommandRunner = async (args, cwd) => {
      if (args[1] === 'view') throw new Error('boom');
      return base(args, cwd);
    };
    const out = await createGhCiHistoryFetcher(runner)([merge(2, 'b', 10)], new CallBudget());
    expect(out.get(2)).toEqual({ runs: null, reason: 'fetch_failed' });
  });

  test('mergesInRun counts auto merges since the previous run', async () => {
    const f: Fake = {
      runs: [run(1, 'a', 0, 'success'), run(2, 'c', 20, 'failure'), run(9, 'd', 40, 'success')],
      jobs: [{ name: 'unit', conclusion: 'failure' }],
      calls: [],
    };
    const pop = [merge(2, 'b', 5), merge(3, 'c', 19)];
    const out = await createGhCiHistoryFetcher(fakeGh(f))(pop, new CallBudget());
    const target = out.get(3)?.runs?.find((r) => r.sha === sha('c'));
    expect(target?.mergesInRun).toBe(2);
    expect(target?.failedJobs).toEqual(['unit']);
  });

  test('git follow-ups parse; failure and bad date give null', async () => {
    const out = `${sha('1')}\x1f${at(5)}\x1ffix: t2 bug\n\nbody\x1e`;
    const ok = await createGitFollowUpFetcher(async () => out)('/repo', at(0));
    expect(ok).toEqual([{ sha: sha('1'), committedAt: at(5), message: 'fix: t2 bug\n\nbody' }]);
    const fail = createGitFollowUpFetcher(async () => {
      throw new Error('x');
    });
    expect(await fail('/repo', at(0))).toBeNull();
    expect(await createGitFollowUpFetcher(async () => out)('/repo', 'nope')).toBeNull();
  });
});

describe('deadline, run attribution and mixed rates', () => {
  test('a call that started in time but finished after the deadline is not trusted (F1)', async () => {
    // list 29,999ms + view 29,999ms + 3ms: each call is under 30s but the total is 60,001ms.
    let t = 0;
    const steps: CommandRunner = async (args) => {
      if (args[1] === 'view') {
        t += 3;
        return JSON.stringify({ jobs: [{ name: 'unit', conclusion: 'failure' }] });
      }
      t += 29_999;
      return JSON.stringify([
        run(1, 'a', 0, 'success'),
        run(2, 'b', 10, 'failure'),
        run(9, 'd', 40, 'success'),
      ]);
    };
    const budget = new CallBudget({ maxCalls: 100, maxMs: 60_000 }, () => t);
    const ok = await createGhCiHistoryFetcher(steps)([merge(2, 'b', 10)], budget);
    expect(ok.get(2)?.reason).toBeNull();
    // A slow view pushes the total past the limit: the late answer must not be used.
    t = 0;
    const slowView: CommandRunner = async (args) => {
      t += args[1] === 'view' ? 30_003 : 29_999;
      return args[1] === 'view'
        ? JSON.stringify({ jobs: [{ name: 'unit', conclusion: 'failure' }] })
        : JSON.stringify([
            run(1, 'a', 0, 'success'),
            run(2, 'b', 10, 'failure'),
            run(9, 'd', 40, 'success'),
          ]);
    };
    const out = await createGhCiHistoryFetcher(slowView)(
      [merge(2, 'b', 10)],
      new CallBudget({ maxCalls: 100, maxMs: 60_000 }, () => t),
    );
    expect(out.get(2)).toEqual({ runs: null, reason: 'limit_exceeded' });
  });

  test('each call gets at most the remaining time as its timeout', async () => {
    const seen: Array<number | undefined> = [];
    let t = 0;
    const r: CommandRunner = async (_a, _c, ms) => {
      seen.push(ms);
      t += 45_000;
      return '[]';
    };
    const budget = new CallBudget({ maxCalls: 100, maxMs: 60_000 }, () => t);
    await createGhCiHistoryFetcher(r)([merge(1, 'a', 0)], budget);
    expect(seen[0]).toBe(30_000);
    expect(seen[1]).toBe(15_000);
  });

  test('a later merge with its own run is not folded into an earlier red run (F3)', async () => {
    const f: Fake = {
      runs: [run(1, 'a', 0, 'success'), run(2, 'b', 10, 'failure'), run(3, 'c', 10.5, 'success')],
      jobs: [{ name: 'unit', conclusion: 'failure' }],
      calls: [],
    };
    const pop = [merge(1, 'a', 0), merge(2, 'b', 10), merge(3, 'c', 10.5)];
    const r = await computePostMergeDefectRate(period, deps(pop, f));
    expect(r.defects.map((d) => d.taskId)).toEqual([2]);
    expect(r.undeterminable.byReason['run covers several merges']).toBeUndefined();
  });

  test('a merge without a run of its own really makes the run ambiguous', async () => {
    const f: Fake = {
      runs: [run(1, 'a', 0, 'success'), run(2, 'c', 20, 'failure'), run(9, 'd', 40, 'success')],
      jobs: [{ name: 'unit', conclusion: 'failure' }],
      calls: [],
    };
    const r = await computePostMergeDefectRate(
      period,
      deps([merge(2, 'b', 5), merge(3, 'c', 19)], f),
    );
    expect(r.totals.defects).toBe(0);
    expect(r.undeterminable.byReason['run covers several merges']).toBe(1);
  });

  test('two rates differ when an undeterminable task is in the mix (F2)', async () => {
    const f: Fake = {
      runs: [run(1, 'a', 0, 'success'), run(3, 'c', 20, 'success')],
      calls: [],
    };
    const pop = [
      merge(1, 'a', 0, { revertSha: sha('f') }),
      merge(2, 'b', 10, { mergeSha: null, cwd: null }),
      merge(3, 'c', 20),
    ];
    const r = await computePostMergeDefectRate(period, deps(pop, f));
    expect(r.totals).toEqual({ autoMerged: 3, defects: 1, undeterminableTasks: 1 });
    expect(r.rates.withUndeterminable).toBeCloseTo(1 / 3);
    expect(r.rates.excludingUndeterminable).toBeCloseTo(1 / 2);
  });

  test('git log finishing after the deadline is reported as limit_exceeded', async () => {
    let t = 0;
    const f: Fake = { runs: [run(1, 'a', 0, 'success')], calls: [] };
    const r = await computePostMergeDefectRate(
      period,
      deps([merge(1, 'a', 0)], f, {
        now: () => t,
        fetchFollowUps: async () => {
          t += 61_000;
          return [];
        },
      }),
    );
    expect(r.undeterminable.items.find((i) => i.kind === 'fix_reference')?.reason).toBe(
      'limit_exceeded',
    );
  });
});

describe('fetchMergedPopulation (DB conversion)', () => {
  const when = (min: number): Date => new Date(T0 + min * 60_000);
  const fakeDb = {
    workflowTransition: {
      findMany: async () => [
        { taskId: 1, createdAt: when(1), task: { theme: { workingDirectory: '/repo' } } },
        { taskId: 1, createdAt: when(9), task: { theme: { workingDirectory: '/repo' } } },
        { taskId: 2, createdAt: when(5), task: { theme: null } },
      ],
    },
    gitHubPullRequest: {
      findMany: async () => [
        {
          linkedTaskId: 1,
          prNumber: 7,
          headBranch: 'bugfix/t1-x',
          integration: { ownerName: 'Me', repositoryName: 'Repo' },
        },
        {
          linkedTaskId: 2,
          prNumber: 7,
          headBranch: 'feature/t2-x',
          integration: { ownerName: 'Other', repositoryName: 'Repo' },
        },
      ],
    },
    prOutcome: {
      findMany: async () => [
        {
          repo: 'me/repo',
          prNumber: 7,
          mergeSha: sha('a'),
          revertSha: sha('f'),
          failureKind: null,
        },
      ],
    },
    theme: { findMany: async () => [] },
  } as unknown as Parameters<typeof fetchMergedPopulation>[2];

  test('joins PR and outcome by repo + number, never across repos', async () => {
    const rows = await fetchMergedPopulation(when(0), when(10), fakeDb);
    expect(rows).toHaveLength(3);
    const t1 = rows.filter((r) => r.taskId === 1);
    expect(t1.every((r) => r.mergeSha === sha('a') && r.revertSha === sha('f'))).toBe(true);
    expect(t1[0]).toMatchObject({ prNumber: 7, branchName: 'bugfix/t1-x', cwd: '/repo' });
    // Same PR number in another repo must not borrow task 1's outcome.
    const t2 = rows.find((r) => r.taskId === 2);
    expect(t2).toMatchObject({ mergeSha: null, revertSha: null, cwd: null });
  });

  test('rows of one task collapse to the latest merge in the aggregation', async () => {
    const rows = await fetchMergedPopulation(when(0), when(10), fakeDb);
    const r = await computePostMergeDefectRate(period, {
      ...deps(rows, { runs: [], calls: [] }),
      readPopulation: async () => rows,
    });
    expect(r.totals.autoMerged).toBe(2);
  });
});
