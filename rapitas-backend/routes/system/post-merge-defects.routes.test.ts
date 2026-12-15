/**
 * post-merge-defects.routes.test
 *
 * Goes through the production entry (`createPostMergeDefectsRoutes` with only leaf
 * I/O replaced): signal (a) must reach gh, limits and failures must come back as
 * undeterminable counts with reasons, and bad periods must be 400.
 */
import { describe, expect, test } from 'bun:test';
import type { MergedTask } from '../../services/supervision/post-merge-defect-evidence';
import { createPostMergeDefectsRoutes, parsePeriod } from './post-merge-defects.routes';

const sha = (c: string): string => c.repeat(40);
const NOW = Date.parse('2026-12-06T00:00:00Z');
const at = (min: number): string => new Date(NOW - 86_400_000 + min * 60_000).toISOString();

const merge = (taskId: number, c: string, min: number): MergedTask => ({
  taskId,
  mergedAt: at(min),
  mergeSha: sha(c),
  prNumber: 200 + taskId,
  branchName: `bugfix/t${taskId}-x`,
  revertSha: null,
  failureKind: null,
  cwd: '/repo',
});

const runRow = (id: number, c: string, min: number, conclusion: string) => ({
  databaseId: id,
  headSha: sha(c),
  conclusion,
  createdAt: at(min),
});

async function get(
  app: ReturnType<typeof createPostMergeDefectsRoutes>,
  qs = '',
): Promise<{ status: number; body: Record<string, any> }> {
  const res = await app.handle(new Request(`http://localhost/supervision/post-merge-defects${qs}`));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe('production entry', () => {
  test('gh is wired: signal (a) reaches gh and a first red is counted with its run as evidence', async () => {
    const calls: string[][] = [];
    const app = createPostMergeDefectsRoutes({
      now: () => NOW,
      readPopulation: async () => [merge(1, 'a', 10), merge(2, 'b', 20)],
      runGh: async (args) => {
        calls.push(args);
        if (args[1] === 'view')
          return JSON.stringify({ jobs: [{ name: 'unit', conclusion: 'failure' }] });
        return JSON.stringify([
          runRow(1, 'a', 10, 'success'),
          runRow(2, 'b', 20, 'failure'),
          runRow(3, 'c', 30, 'success'),
        ]);
      },
      runGit: async () => '',
    });
    const { status, body } = await get(app);
    expect(status).toBe(200);
    expect(calls.length).toBeGreaterThan(0);
    expect(body.totals.autoMerged).toBe(2);
    expect(body.totals.defects).toBe(1);
    expect(body.rates.withUndeterminable).toBe(0.5);
    expect(body.defects[0].taskId).toBe(2);
    expect(body.defects[0].signals[0]).toMatchObject({
      kind: 'ci_first_red',
      evidence: [sha('b')],
    });
    expect(body.undeterminable.byReason.fetch_failed).toBeUndefined();
  });

  test('gh missing/failing => undeterminable with fetch_failed reason and count, 200', async () => {
    const app = createPostMergeDefectsRoutes({
      now: () => NOW,
      readPopulation: async () => [merge(1, 'a', 10)],
      runGh: async () => {
        throw new Error('gh not found');
      },
      runGit: async () => {
        throw new Error('git down');
      },
    });
    const { status, body } = await get(app);
    expect(status).toBe(200);
    expect(body.totals.defects).toBe(0);
    expect(body.undeterminable.items.map((i: { reason: string }) => i.reason)).toEqual(
      expect.arrayContaining(['fetch_failed']),
    );
    expect(body.undeterminable.byReason.fetch_failed).toBe(2);
  });

  test('call limit exceeded => limit_exceeded reported with a count', async () => {
    const app = createPostMergeDefectsRoutes({
      now: () => NOW,
      limits: { maxCalls: 0, maxMs: 60_000 },
      readPopulation: async () => [merge(1, 'a', 10)],
      runGh: async () => '[]',
      runGit: async () => '',
    });
    const { body } = await get(app);
    expect(body.undeterminable.byReason.limit_exceeded).toBe(2);
  });

  test('time limit exceeded while a call is running => limit_exceeded with a count', async () => {
    let t = NOW;
    const app = createPostMergeDefectsRoutes({
      now: () => t,
      readPopulation: async () => [merge(1, 'a', 10)],
      runGh: async () => {
        t += 61_000;
        return JSON.stringify([runRow(1, 'a', 10, 'success')]);
      },
      runGit: async () => '',
    });
    const { status, body } = await get(app);
    expect(status).toBe(200);
    expect(body.totals.defects).toBe(0);
    expect(body.undeterminable.byReason.limit_exceeded).toBe(2);
  });

  test('empty population returns zero counts and null rates', async () => {
    const app = createPostMergeDefectsRoutes({
      now: () => NOW,
      readPopulation: async () => [],
      runGh: async () => '[]',
      runGit: async () => '',
    });
    const { status, body } = await get(app);
    expect(status).toBe(200);
    expect(body.totals.autoMerged).toBe(0);
    expect(body.rates.withUndeterminable).toBeNull();
  });

  test('population read failure => 500 with success:false', async () => {
    const app = createPostMergeDefectsRoutes({
      now: () => NOW,
      readPopulation: async () => {
        throw new Error('db down');
      },
    });
    const { status, body } = await get(app);
    expect(status).toBe(500);
    expect(body.success).toBe(false);
  });
});

describe('period validation', () => {
  const app = createPostMergeDefectsRoutes({ now: () => NOW, readPopulation: async () => [] });

  test.each([
    ['?from=nope', 400],
    ['?from=2026-12-05&to=2026-12-01', 400],
    ['?from=2026-01-01&to=2026-12-01', 400],
    ['?from=2026-02-30', 400],
    ['?from=12/01/2026', 400],
    ['?from=2026-11-06T25:00', 400],
    ['?from=2026-11-06&to=2026-12-05', 200],
  ])('%s => %i', async (qs, expected) => {
    expect((await get(app, qs)).status).toBe(expected);
  });

  test('default is the last 30 days and a date-only `to` covers that whole day', () => {
    const d = parsePeriod({}, NOW);
    expect(d.ok && NOW - d.from.getTime()).toBe(30 * 86_400_000);
    const e = parsePeriod({ from: '2026-12-01', to: '2026-12-01' }, NOW);
    expect(e.ok && e.to.toISOString()).toBe('2026-12-01T23:59:59.999Z');
  });

  test('exactly 90 days is accepted, 91 is not', () => {
    const from = '2026-09-01T00:00:00Z';
    expect(parsePeriod({ from, to: '2026-11-30T00:00:00Z' }, NOW).ok).toBe(true);
    expect(parsePeriod({ from, to: '2026-11-30T00:00:01Z' }, NOW).ok).toBe(false);
  });
});
