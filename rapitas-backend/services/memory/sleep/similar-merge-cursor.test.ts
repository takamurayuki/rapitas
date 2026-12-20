/**
 * similar-merge cursor テスト
 *
 * Each nightly merge run must continue from where the previous one stopped, so
 * that repeated runs eventually see every cluster: after a timeout, the cluster
 * cap, a vanished group or a failed write, and back to the head after the last
 * cluster.
 */
import { describe, expect, test } from 'bun:test';
import { createFakeSleepDb } from './fake-sleep-db.test-support';
import { runSimilarMerge, type MergeDeps, type SimilarMergeResult } from './similar-merge';
import type { RunSleepTx } from './sleep-db';

const NOW = new Date('2026-11-30T01:00:00Z');
const DIM = 64;
const HANG = new Promise<never>(() => {});

function setup() {
  const fake = createFakeSleepDb(NOW);
  const vectors = new Map<number, number[]>();
  /** Seed id of every summary request, in order. */
  const seeds: number[] = [];
  const s = {
    fake,
    seeds,
    answer: (_call: number, _seed: number): Promise<{ title: string; content: string } | null> =>
      Promise.resolve(null),
    runTx: fake.runTx as RunSleepTx,
    /** entryId → time its next vector read takes, standing in for a huge group. */
    delays: new Map<number, number>(),
    loadDelay: 0,
    /** Time each candidate's model read takes, which only the grouping does. */
    groupDelay: 0,
    /** Vector reads, which only the similarity work does. */
    reads: 0,
    /** Undo the slowdowns. */
    restore: () => {
      s.loadDelay = 0;
      s.groupDelay = 0;
      fake.tables.knowledgeEntry.findMany = findMany;
    },
  };
  const findMany = fake.tables.knowledgeEntry.findMany;
  const busy = (ms: number) => {
    const until = Date.now() + ms;
    while (Date.now() < until);
  };
  const entryVector = (id: number) => ({
    get embedding() {
      s.reads++;
      busy(s.delays.get(id) ?? 0);
      s.delays.delete(id);
      return vectors.get(id)!;
    },
    get model() {
      busy(s.groupDelay);
      return 'm1';
    },
  });
  const deps: MergeDeps = {
    summarize: (entries) => {
      seeds.push(entries[0].id);
      return s.answer(seeds.length, entries[0].id);
    },
    enqueueEmbed: async () => {},
    invalidateLexical: () => {},
    deleteEmbedding: () => {},
    loadEmbeddings: (ids) => {
      // NOTE: the patrol asks with no ids here, so only the candidate load is slowed.
      if (ids.length > 0) busy(s.loadDelay);
      return new Map(ids.filter((id) => vectors.has(id)).map((id) => [id, entryVector(id)]));
    },
  };
  let axis = 0;
  /** Add one two-entry cluster; each cluster is orthogonal to every other. */
  const cluster = (firstId: number, themeId = 1) => {
    const vec = Array.from({ length: DIM }, (_, i) => (i === axis ? 1 : 0));
    axis++;
    for (const id of [firstId, firstId + 1]) {
      vectors.set(id, vec);
      fake.tables.knowledgeEntry.insert({
        id,
        sourceType: 'agent_execution',
        title: `K${id}`,
        content: `本文${id}`,
        themeId,
      });
    }
  };
  /** Add one entry with no close neighbour. */
  const single = (id: number) => {
    cluster(id, 1);
    fake.tables.knowledgeEntry.rows.pop();
    vectors.delete(id + 1);
  };
  let cursor: SimilarMergeResult['nextCursor'] = null;
  /** One night; the returned position is handed to the next one. */
  const run = async (maxClusters = 100, budgetMs = 60_000) => {
    seeds.length = 0;
    const res = await runSimilarMerge({
      db: fake.db,
      runTx: s.runTx,
      now: NOW,
      deadline: Date.now() + budgetMs,
      maxClusters,
      minSimilarity: 0.92,
      deps,
      cursor,
    });
    cursor = res.nextCursor;
    return res;
  };
  return Object.assign(s, { cluster, single, run });
}

/** Cluster seeds 1, 3, 5, ... for `n` clusters. */
function withClusters(n: number) {
  const s = setup();
  for (let i = 0; i < n; i++) s.cluster(i * 2 + 1);
  return s;
}

describe('runSimilarMerge resume position', () => {
  test('resumes from the 11th cluster after a timeout', async () => {
    const s = withClusters(30);
    let answerLate: (summary: { title: string; content: string }) => void = () => {};
    const late = new Promise<{ title: string; content: string }>((r) => (answerLate = r));
    s.answer = (call) => (call <= 10 ? Promise.resolve(null) : late);
    const first = await s.run(100, 500);
    expect(first.timedOut).toBe(true);
    expect(first.skippedLlm).toBe(10);

    const { rows } = s.fake.tables.knowledgeEntry;
    const before = structuredClone(rows);
    answerLate({ title: '統合', content: '本文' });
    // A macrotask later, any write chained on the late summary has run.
    await new Promise((r) => setTimeout(r, 0));
    expect(rows).toHaveLength(60);
    expect(rows.filter((r) => r.id === 21 || r.id === 22).map((r) => r.forgettingStage)).toEqual([
      'active',
      'active',
    ]);
    expect(rows).toEqual(before);

    s.answer = () => Promise.resolve(null);
    await s.run();
    expect(s.seeds[0]).toBe(21);
    expect(s.seeds).toHaveLength(20);
  });

  test('returns to the head after the last cluster', async () => {
    const s = withClusters(12);
    await s.run(10);
    const second = await s.run(10);
    expect(s.seeds).toEqual([21, 23]);
    expect(second.nextCursor).toBeNull();
    await s.run(10);
    expect(s.seeds[0]).toBe(1);
  });

  test('finishes with a head cursor when there are no candidates', async () => {
    const s = setup();
    const res = await s.run();
    expect(res.merged).toBe(0);
    expect(res.clusters).toBe(0);
    expect(res.nextCursor).toBeNull();
  });

  test('clears the cursor when exactly maxClusters remain', async () => {
    const s = withClusters(10);
    const res = await s.run(10);
    expect(s.seeds).toHaveLength(10);
    expect(res.nextCursor).toBeNull();
  });

  test('reaches later groups although new clusters appear in the first', async () => {
    const s = withClusters(3);
    s.cluster(7, 2);
    await s.run(2);
    expect(s.seeds).toEqual([1, 3]);
    s.cluster(9, 1);
    const second = await s.run(2);
    expect(s.seeds).toEqual([5, 7]);
    expect(second.nextCursor).toBeNull();
    await s.run(100);
    expect(s.seeds).toContain(9);
  });

  test('continues with the next group when the recorded one is gone', async () => {
    const s = withClusters(2);
    s.cluster(5, 2);
    s.cluster(7, 3);
    await s.run(3);
    for (const r of s.fake.tables.knowledgeEntry.rows)
      if (r.themeId === 2) r.forgettingStage = 'archived';
    await s.run(3);
    expect(s.seeds).toEqual([7]);
  });

  test('counts a failed write and moves on', async () => {
    const s = withClusters(3);
    s.answer = () => Promise.resolve({ title: '統合', content: '本文' });
    let writes = 0;
    s.runTx = (fn) => (++writes === 1 ? Promise.reject(new Error('disk full')) : s.fake.runTx(fn));
    const res = await s.run();
    expect(res.errored).toBe(1);
    expect(res.merged).toBe(2);
    expect(s.seeds).toEqual([1, 3, 5]);
  });

  test('does not stall on a first cluster that always times out', async () => {
    const s = withClusters(2);
    s.answer = (_call, seed) => (seed === 1 ? HANG : Promise.resolve(null));
    const first = await s.run(100, 300);
    expect(first.timedOut).toBe(true);
    await s.run(100, 300);
    expect(s.seeds).toEqual([3]);
  });
});

/**
 * The time limit can run out before or inside the similarity work. Every night
 * that has a seed left must advance the position, without starting similarity
 * work after the time is over.
 */
describe('runSimilarMerge when the similarity work uses up the time', () => {
  const BUDGET = 150;
  const SLOW = 250;

  test('a slow seed without neighbours is counted as seen', async () => {
    const s = setup();
    s.single(1);
    s.cluster(2);
    s.delays.set(1, SLOW);
    const res = await s.run(100, BUDGET);
    expect(res.timedOut).toBe(true);
    expect(res.nextCursor?.seedId).toBe(1);
  });

  test('a slow first cluster is skipped instead of being rescanned forever', async () => {
    const s = withClusters(3);
    s.delays.set(1, SLOW);
    const first = await s.run(100, BUDGET);
    expect(first.timedOut).toBe(true);
    expect(s.seeds).toEqual([]);
    expect(first.nextCursor).toMatchObject({ seedId: 1, heldIds: [1, 2] });
    await s.run();
    expect(s.seeds).toEqual([3, 5]);
  });

  test('a slow seed in a resumed group does not repeat every night', async () => {
    const s = withClusters(4);
    await s.run(1);
    s.delays.set(3, SLOW);
    const second = await s.run(100, BUDGET);
    expect(second.nextCursor?.seedId).toBe(3);
    s.delays.set(5, SLOW);
    const third = await s.run(100, BUDGET);
    expect(third.nextCursor?.seedId).toBe(5);
  });

  test('a cluster reached after the time is over is kept when the night already advanced', async () => {
    const s = setup();
    s.single(1);
    // Another theme, so only its own seed reads the slow vector.
    s.cluster(2, 2);
    s.delays.set(2, SLOW);
    const first = await s.run(100, BUDGET);
    expect(first.nextCursor?.seedId).toBe(1);
    await s.run();
    expect(s.seeds).toEqual([2]);
  });
});

/** Each way the preparation alone can use up a whole night. */
const EXHAUSTED: Array<[string, (s: ReturnType<typeof setup>) => void]> = [
  [
    'the patrol',
    (s) => {
      const table = s.fake.tables.knowledgeEntry;
      const findMany = table.findMany.bind(table);
      table.findMany = async (args = {}) => {
        if (args.where?.validationMethod) await new Promise((r) => setTimeout(r, 250));
        return findMany(args);
      };
    },
  ],
  ['the candidate load', (s) => void (s.loadDelay = 250)],
  ['the grouping', (s) => void (s.groupDelay = 60)],
];

describe.each(EXHAUSTED)('runSimilarMerge when %s uses up every night', (_name, exhaust) => {
  /**
   * Seed recorded after each of `nights` nights that start their seeds too late
   * (null = pass complete). Such a night does no similarity work and no summary.
   */
  const positions = async (s: ReturnType<typeof setup>, nights: number) => {
    const seen: Array<number | null> = [];
    for (let i = 0; i < nights; i++) {
      s.reads = 0;
      const res = await s.run(100, 150);
      expect(s.reads).toBe(0);
      expect(s.seeds).toEqual([]);
      seen.push(res.nextCursor?.seedId ?? null);
    }
    return seen;
  };

  test('from the head, each night passes exactly one seed', async () => {
    const s = withClusters(2);
    s.cluster(5, 2);
    exhaust(s);
    expect(await positions(s, 7)).toEqual([1, 2, 3, 4, 5, 6, null]);
  });

  test('from the middle of a pass, each night passes exactly one seed', async () => {
    const s = withClusters(2);
    s.cluster(5, 2);
    await s.run(1);
    exhaust(s);
    expect(await positions(s, 5)).toEqual([3, 4, 5, 6, null]);
  });

  test('the passed seeds are examined on the next pass', async () => {
    const s = withClusters(2);
    exhaust(s);
    await positions(s, 5);
    s.restore();
    await s.run();
    expect(s.seeds).toEqual([1, 3]);
  });
});
