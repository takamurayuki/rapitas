/**
 * similar-merge テスト
 *
 * The nightly merge folds a cluster of close active entries into one entry
 * that keeps `src:<id>` provenance, archives and rejects the originals with a
 * `merged_into:<id>` pointer, queues the merged entry for embedding and drops
 * the originals' vectors. It must skip other features' rows (hypothesis,
 * concern, idea, playbook, supervisor lesson), conflicted entries and other
 * themes, leave everything untouched when the LLM fails or an original moved
 * meanwhile, and put back an original that some other path revived.
 */
import { describe, expect, test } from 'bun:test';
import {
  closeVectorDb,
  getEmbeddingsByIds,
  openVectorIndex,
  upsertEmbedding,
} from '../rag/vector-index';
import { createFakeSleepDb } from './fake-sleep-db.test-support';
import { runSimilarMerge, type MergeDeps } from './similar-merge';

const NOW = new Date('2026-11-30T01:00:00Z');
const FAR = Date.now() + 600_000;
const A = [1, 0, 0];
const A2 = [0.99, 0.1, 0];
const A3 = [0.98, 0, 0.12];
const FARVEC = [0, 1, 0];

function setup(vectors: Record<number, number[]>) {
  const fake = createFakeSleepDb(NOW);
  const t = fake.tables;
  const calls = { embed: [] as number[], deleted: [] as number[], invalidated: 0, summarize: 0 };
  let summary: { title: string; content: string } | null = {
    title: '統合',
    content: '統合した本文',
  };
  const deps: MergeDeps = {
    summarize: async () => {
      calls.summarize++;
      return summary;
    },
    enqueueEmbed: async (e) => {
      calls.embed.push(e.id);
    },
    invalidateLexical: () => {
      calls.invalidated++;
    },
    deleteEmbedding: (id) => {
      calls.deleted.push(id);
    },
    loadEmbeddings: (ids) =>
      new Map(
        ids
          .filter((id) => vectors[id])
          .map((id) => [id, { embedding: vectors[id], model: 'm1' }] as const),
      ),
  };
  const entry = (id: number, extra: Record<string, unknown> = {}) =>
    t.knowledgeEntry.insert({
      id,
      sourceType: 'agent_execution',
      title: `K${id}`,
      content: `本文${id}`,
      themeId: 1,
      confidence: 0.6,
      ...extra,
    });
  const run = () =>
    runSimilarMerge({
      db: fake.db,
      runTx: fake.runTx,
      now: NOW,
      deadline: FAR,
      maxClusters: 10,
      minSimilarity: 0.92,
      deps,
    });
  const get = (id: number) => t.knowledgeEntry.rows.find((r) => r.id === id);
  const setSummary = (s: typeof summary) => {
    summary = s;
  };
  return { fake, t, deps, calls, entry, run, get, setSummary };
}

describe('runSimilarMerge', () => {
  test('(a)(b)(c) three close entries become one merged entry with provenance', async () => {
    const s = setup({ 1: A, 2: A2, 3: A3, 4: FARVEC });
    s.entry(1);
    s.entry(2, { confidence: 0.9 });
    s.entry(3);
    s.entry(4);
    const res = await s.run();
    expect(res.merged).toBe(1);
    const merged = s.t.knowledgeEntry.rows.filter((r) =>
      String(r.sourceId ?? '').startsWith('sleep_merge:'),
    );
    expect(merged).toHaveLength(1);
    const m = merged[0];
    const tags = JSON.parse(String(m.tags)) as string[];
    expect(tags.filter((x) => x.startsWith('src:')).sort()).toEqual(['src:1', 'src:2', 'src:3']);
    expect(m.sourceType).toBe('consolidated');
    expect(m.validationStatus).toBe('pending');
    expect(m.forgettingStage).toBe('active');
    expect(m.themeId).toBe(1);
    expect(m.confidence as number).toBeCloseTo(0.7, 5);
    for (const id of [1, 2, 3]) {
      expect(s.get(id)?.forgettingStage).toBe('archived');
      expect(s.get(id)?.validationStatus).toBe('rejected');
      expect(s.get(id)?.validationMethod).toBe(`merged_into:${m.id}`);
    }
    expect(s.get(4)?.forgettingStage).toBe('active');
    expect(s.calls.embed).toEqual([m.id as number]);
    expect(s.calls.deleted.sort()).toEqual([1, 2, 3]);
    expect(s.calls.invalidated).toBe(1);
  });

  test('(d) other features’ rows are never merged, however close', async () => {
    const types = ['hypothesis', 'concern', 'idea_box', 'playbook', 'supervisor_lesson'];
    const vectors: Record<number, number[]> = {};
    types.forEach((_, i) => {
      vectors[10 + i * 2] = A;
      vectors[11 + i * 2] = A2;
    });
    const s = setup(vectors);
    types.forEach((sourceType, i) => {
      s.entry(10 + i * 2, { sourceType });
      s.entry(11 + i * 2, { sourceType });
    });
    const res = await s.run();
    expect(res.merged).toBe(0);
    expect(s.t.knowledgeEntry.rows.every((r) => r.forgettingStage === 'active')).toBe(true);
    expect(s.calls.summarize).toBe(0);
  });

  test('(e) conflicted entries and entries in an unresolved contradiction are skipped', async () => {
    const s = setup({ 1: A, 2: A2, 3: A, 4: FARVEC });
    s.entry(1, { validationStatus: 'conflict' });
    s.entry(2);
    s.entry(3);
    s.entry(4);
    s.t.knowledgeContradiction.insert({ entryAId: 3, entryBId: 99, resolution: null });
    const res = await s.run();
    expect(res.merged).toBe(0);
    expect(s.get(2)?.forgettingStage).toBe('active');
  });

  test('(f) entries of different themes are not merged', async () => {
    const s = setup({ 1: A, 2: A2 });
    s.entry(1, { themeId: 1 });
    s.entry(2, { themeId: 2 });
    expect((await s.run()).merged).toBe(0);
  });

  test('(g) a failed summary leaves the originals active', async () => {
    const s = setup({ 1: A, 2: A2 });
    s.entry(1);
    s.entry(2);
    s.setSummary(null);
    const res = await s.run();
    expect(res.skippedLlm).toBe(1);
    expect(s.get(1)?.forgettingStage).toBe('active');
    expect(s.t.knowledgeEntry.rows).toHaveLength(2);
    expect(s.calls.deleted).toHaveLength(0);
  });

  test('(h) an original archived during the LLM call aborts the merge', async () => {
    const s = setup({ 1: A, 2: A2 });
    s.entry(1);
    s.entry(2);
    s.deps.summarize = async () => {
      // Another path (forgetting sweep, a user edit) retires entry 2 meanwhile.
      const e2 = s.get(2);
      if (e2) e2.forgettingStage = 'archived';
      return { title: '統合', content: '本文' };
    };
    const res = await s.run();
    expect(res.aborted).toBe(1);
    expect(res.merged).toBe(0);
    expect(s.t.knowledgeEntry.rows).toHaveLength(2);
    expect(s.get(1)?.forgettingStage).toBe('active');
    expect(s.get(1)?.validationMethod).toBeNull();
    expect(s.calls.embed).toHaveLength(0);
  });

  test('(i) a revived merged original is put back to rejected/archived', async () => {
    const s = setup({ 5: A });
    s.entry(5, {
      forgettingStage: 'active',
      validationStatus: 'pending',
      validationMethod: 'merged_into:40',
    });
    const res = await s.run();
    expect(res.restored).toBe(1);
    expect(s.get(5)?.forgettingStage).toBe('archived');
    expect(s.get(5)?.validationStatus).toBe('rejected');
    expect(s.calls.deleted).toContain(5);
  });

  test('a merged entry still without a vector is queued for embedding again', async () => {
    const s = setup({});
    s.entry(40, { sourceType: 'consolidated', sourceId: 'sleep_merge:1,2' });
    const res = await s.run();
    expect(res.reembedded).toBe(1);
    expect(s.calls.embed).toEqual([40]);
  });

  test('running again after a merge merges nothing more', async () => {
    const s = setup({ 1: A, 2: A2 });
    s.entry(1);
    s.entry(2);
    await s.run();
    const second = await s.run();
    expect(second.merged).toBe(0);
    expect(s.calls.summarize).toBe(1);
  });
});

describe('getEmbeddingsByIds (temporary SQLite)', () => {
  test('returns stored vectors by id across chunks, skipping missing ids', () => {
    // NOTE: an in-memory database — on Windows a closed file-backed SQLite
    // can stay locked (EBUSY) and fail the cleanup, not the assertion.
    openVectorIndex(':memory:');
    try {
      expect(getEmbeddingsByIds([]).size).toBe(0);
      upsertEmbedding(1, [1, 0, 0], 'a', 'm1');
      upsertEmbedding(2, [0, 1, 0], 'b', 'm2');
      // 1001 ids span three IN chunks of 500.
      const ids = [1, 2, ...Array.from({ length: 999 }, (_, i) => 1000 + i)];
      const got = getEmbeddingsByIds(ids);
      expect([...got.keys()].sort()).toEqual([1, 2]);
      expect(got.get(1)?.model).toBe('m1');
      expect(got.get(2)?.embedding).toEqual([0, 1, 0]);
    } finally {
      closeVectorDb();
    }
  });
});
