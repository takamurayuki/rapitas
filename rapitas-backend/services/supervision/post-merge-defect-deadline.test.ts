/**
 * post-merge-defect-deadline.test
 *
 * Deadline handling for git / gh calls, open-ended CI runs and mixed-rate
 * values of the post-merge defect rate (split from post-merge-defect-rate.test
 * to stay under the test line limit).
 */
import { describe, expect, test } from 'bun:test';
import {
  CallBudget,
  createGhCiHistoryFetcher,
  type CommandRunner,
  type MergedTask,
} from './post-merge-defect-evidence';
import { fetchMergedPopulation } from './post-merge-defect-population';
import { computePostMergeDefectRate, type RateDeps } from './post-merge-defect-rate';

const sha = (c: string): string => c.repeat(40);
const T0 = Date.parse('2026-12-01T00:00:00Z');
const at = (min: number): string => new Date(T0 + min * 60_000).toISOString();
const period = { from: new Date(T0), to: new Date(T0 + 86_400_000) };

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
}
const run = (id: number, c: string, min: number, conclusion: string) => ({
  databaseId: id,
  headSha: sha(c),
  conclusion,
  createdAt: at(min),
});
function deps(pop: MergedTask[], f: Fake, over: Partial<RateDeps> = {}): RateDeps {
  const gh: CommandRunner = async (args) => {
    f.calls.push(args);
    if (args[1] === 'view') return JSON.stringify({ jobs: f.jobs ?? [] });
    return JSON.stringify(f.runs);
  };
  return {
    readPopulation: async () => pop,
    fetchCiHistory: createGhCiHistoryFetcher(gh),
    fetchFollowUps: async () => [],
    ...over,
  };
}

describe('git deadline and open-ended runs', () => {
  const f = (): Fake => ({ runs: [run(1, 'a', 0, 'success')], calls: [] });

  test('git log gets the remaining time as its timeout (F1)', async () => {
    let t = 0;
    let seen: number | undefined;
    const g: Fake = f();
    await computePostMergeDefectRate(
      period,
      deps([merge(1, 'a', 0)], g, {
        now: () => t,
        fetchCiHistory: async () => {
          t = 59_999;
          return new Map();
        },
        fetchFollowUps: async (_c, _s, ms) => {
          seen = ms;
          return [];
        },
      }),
    );
    expect(seen).toBe(1);
  });

  test('a runner killed after the deadline is limit_exceeded, not fetch_failed (F1)', async () => {
    let t = 0;
    const killed: CommandRunner = async () => {
      t += 60_001;
      throw new Error('timed out');
    };
    const out = await createGhCiHistoryFetcher(killed)(
      [merge(1, 'a', 0)],
      new CallBudget({ maxCalls: 100, maxMs: 60_000 }, () => t),
    );
    expect(out.get(1)).toEqual({ runs: null, reason: 'limit_exceeded' });
  });

  test('a red run with no following run is undeterminable, never a defect (F3)', async () => {
    const g: Fake = {
      runs: [run(1, 'a', 0, 'success'), run(2, 'b', 10, 'failure')],
      jobs: [{ name: 'unit', conclusion: 'failure' }],
      calls: [],
    };
    const r = await computePostMergeDefectRate(period, deps([merge(2, 'b', 10)], g));
    expect(r.totals.defects).toBe(0);
    expect(r.undeterminable.byReason.order_unknown).toBe(1);
  });

  test('two undeterminable tasks among five: rates are 1/5 and 1/3 (F2)', async () => {
    const g: Fake = {
      runs: [run(1, 'a', 0, 'success'), run(4, 'd', 30, 'success'), run(5, 'e', 40, 'success')],
      calls: [],
    };
    const pop = [
      merge(1, 'a', 0, { revertSha: sha('f') }),
      merge(2, 'b', 10, { mergeSha: null, cwd: null }),
      merge(3, 'c', 20, { mergeSha: null, cwd: null }),
      merge(4, 'd', 30),
      merge(5, 'e', 40),
    ];
    const r = await computePostMergeDefectRate(period, deps(pop, g));
    expect(r.totals).toEqual({ autoMerged: 5, defects: 1, undeterminableTasks: 2 });
    expect(r.rates.withUndeterminable).toBeCloseTo(1 / 5);
    expect(r.rates.excludingUndeterminable).toBeCloseTo(1 / 3);
  });

  test('population query asks for both auto-merge causes in the period (F2)', async () => {
    let where: unknown;
    const db = {
      workflowTransition: {
        findMany: async (a: { where: unknown }) => {
          where = a.where;
          return [];
        },
      },
    } as unknown as Parameters<typeof fetchMergedPopulation>[2];
    const from = new Date(T0);
    const to = new Date(T0 + 1000);
    await fetchMergedPopulation(from, to, db);
    expect(where).toEqual({
      cause: { in: ['auto_merged', 'auto_merge_recovered'] },
      createdAt: { gte: from, lte: to },
    });
  });

  test('runs created at the same instant: order_unknown whichever way they arrive (F3)', async () => {
    const jobs = [{ name: 'unit', conclusion: 'failure' }];
    const red = run(2, 'b', 10, 'failure');
    const green = run(3, 'c', 10, 'success');
    const first = run(1, 'a', 0, 'success');
    for (const runs of [
      [first, red, green],
      [first, green, red],
    ]) {
      const r = await computePostMergeDefectRate(
        period,
        deps([merge(2, 'b', 10)], { runs, jobs, calls: [] }),
      );
      expect(r.totals.defects).toBe(0);
      expect(r.undeterminable.byReason.order_unknown).toBe(1);
    }
  });

  test('tied comparison runs: order_unknown whichever way they arrive (F3)', async () => {
    const jobs = [{ name: 'unit', conclusion: 'failure' }];
    const ok = run(1, 'a', 0, 'success');
    const bad = run(4, 'd', 0, 'failure');
    const red = run(2, 'b', 10, 'failure');
    const after = run(3, 'c', 20, 'success');
    for (const runs of [
      [ok, bad, red, after],
      [bad, ok, red, after],
    ]) {
      const r = await computePostMergeDefectRate(
        period,
        deps([merge(2, 'b', 10)], { runs, jobs, calls: [] }),
      );
      expect(r.totals.defects).toBe(0);
      expect(r.undeterminable.byReason.order_unknown).toBe(1);
    }
  });
});
