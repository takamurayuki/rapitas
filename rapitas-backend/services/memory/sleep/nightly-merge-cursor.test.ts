/**
 * nightly merge cursor テスト
 *
 * From the scheduler's entry point `runKnowledgeSleep`: the merge position is
 * recorded in the `knowledge_sleep_run` event and read back the next night.
 * Only the DB, the LLM and the embeddings are replaced.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createFakeSleepDb } from './fake-sleep-db.test-support';
import { runKnowledgeSleep } from './nightly';
import type { MergeDeps } from './similar-merge';
import type { RunSleepTx } from './sleep-db';

const NOW = new Date('2026-11-30T01:00:00Z');
const ENV = ['RAPITAS_KB_SLEEP_MERGE_MAX_MS', 'RAPITAS_KB_SLEEP_MERGE_MAX_CLUSTERS'];
const saved = ENV.map((k) => process.env[k]);

beforeEach(() => {
  process.env.RAPITAS_KB_SLEEP_MERGE_MAX_MS = '500';
  process.env.RAPITAS_KB_SLEEP_MERGE_MAX_CLUSTERS = '100';
});

afterEach(() => {
  ENV.forEach((k, i) => {
    if (saved[i] === undefined) delete process.env[k];
    else process.env[k] = saved[i];
  });
});

/** `n` two-entry clusters with seeds 1, 3, 5, ... */
function setup(n: number) {
  const fake = createFakeSleepDb(NOW);
  const vectors = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const vec = Array.from({ length: n }, (_, j) => (j === i ? 1 : 0));
    for (const id of [i * 2 + 1, i * 2 + 2]) {
      vectors.set(id, vec);
      fake.tables.knowledgeEntry.insert({
        id,
        sourceType: 'agent_execution',
        title: `K${id}`,
        content: `本文${id}`,
        themeId: 1,
      });
    }
  }
  const seeds: number[] = [];
  const s = {
    fake,
    seeds,
    answer: (_call: number): Promise<{ title: string; content: string } | null> =>
      Promise.resolve(null),
    runTx: fake.runTx as RunSleepTx,
    /** Time the next read of entry 1's vector takes. */
    slowFirst: 0,
  };
  const mergeDeps: MergeDeps = {
    summarize: (entries) => {
      seeds.push(entries[0].id);
      return s.answer(seeds.length);
    },
    enqueueEmbed: async () => {},
    invalidateLexical: () => {},
    deleteEmbedding: () => {},
    loadEmbeddings: (ids) =>
      new Map(
        ids
          .filter((id) => vectors.has(id))
          .map((id) => {
            const vector = {
              get embedding() {
                const until = Date.now() + (id === 1 ? s.slowFirst : 0);
                if (id === 1) s.slowFirst = 0;
                while (Date.now() < until);
                return vectors.get(id)!;
              },
              model: 'm1',
            };
            return [id, vector] as const;
          }),
      ),
  };
  const night = () => {
    seeds.length = 0;
    return runKnowledgeSleep(NOW, undefined, { db: fake.db, runTx: s.runTx, mergeDeps });
  };
  /** Payload of the latest recorded run. */
  const recorded = () =>
    JSON.parse(String(fake.tables.timelineEvent.rows.at(-1)?.payload)) as {
      mergeCursor?: unknown;
      merge: { errored?: number };
    };
  return Object.assign(s, { night, recorded });
}

describe('runKnowledgeSleep merge position', () => {
  test('resumes from the 11th cluster through runKnowledgeSleep', async () => {
    const s = setup(30);
    let answerLate: (summary: { title: string; content: string }) => void = () => {};
    const late = new Promise<{ title: string; content: string }>((r) => (answerLate = r));
    s.answer = (call) => (call <= 10 ? Promise.resolve(null) : late);
    await s.night();
    expect(s.seeds).toHaveLength(11);

    const { rows } = s.fake.tables.knowledgeEntry;
    // Taken here because other nightly stages may add rows of their own.
    const before = structuredClone(rows);
    answerLate({ title: '統合', content: '本文' });
    // A macrotask later, any write chained on the late summary has run.
    await new Promise((r) => setTimeout(r, 0));
    expect(rows).toHaveLength(before.length);
    expect(rows.filter((r) => r.id === 21 || r.id === 22).map((r) => r.forgettingStage)).toEqual([
      'active',
      'active',
    ]);
    expect(rows).toEqual(before);

    s.answer = () => Promise.resolve(null);
    await s.night();
    expect(s.seeds[0]).toBe(21);
  });

  test('starts from the head when the recorded cursor is broken', async () => {
    const broken = [
      'not json',
      'null',
      '{"mergeCursor":"x"}',
      '{"mergeCursor":{"group":"-|1|m1","seedId":-1,"maxId":99,"heldIds":[]}}',
      '{"mergeCursor":{"group":"-|1|m1","seedId":1,"maxId":99,"heldIds":["2"]}}',
    ];
    for (const payload of broken) {
      const s = setup(2);
      s.fake.tables.timelineEvent.insert({ eventType: 'knowledge_sleep_run', payload });
      const summary = await s.night();
      expect(s.seeds).toEqual([1, 3]);
      expect(summary?.merge).not.toHaveProperty('error');
      expect(s.recorded().mergeCursor).toBeNull();
    }

    const s = setup(2);
    s.fake.tables.timelineEvent.findFirst = async () => {
      throw new Error('read failed');
    };
    await s.night();
    expect(s.seeds).toEqual([1, 3]);
    expect(s.recorded().mergeCursor).toBeNull();
  });

  test('records errored count and mergeCursor in the run event', async () => {
    process.env.RAPITAS_KB_SLEEP_MERGE_MAX_CLUSTERS = '1';
    const s = setup(3);
    s.answer = () => Promise.resolve({ title: '統合', content: '本文' });
    s.runTx = () => Promise.reject(new Error('disk full'));
    await s.night();
    expect(s.recorded().merge.errored).toBe(1);
    expect(s.recorded().mergeCursor).toEqual({
      group: '-|1|m1',
      seedId: 1,
      maxId: 6,
      heldIds: [1, 2],
    });
  });

  test('advances although the first seed uses up the whole night', async () => {
    const s = setup(3);
    s.slowFirst = 700;
    await s.night();
    expect(s.seeds).toEqual([]);
    expect(s.recorded().mergeCursor).toMatchObject({ seedId: 1, heldIds: [1, 2] });
    await s.night();
    expect(s.seeds).toEqual([3, 5]);
  });

  test('advances although the patrol uses up the whole night', async () => {
    const s = setup(3);
    const table = s.fake.tables.knowledgeEntry;
    const findMany = table.findMany.bind(table);
    table.findMany = async (args = {}) => {
      if (args.where?.validationMethod) await new Promise((r) => setTimeout(r, 700));
      return findMany(args);
    };
    await s.night();
    expect(s.seeds).toEqual([]);
    expect(s.recorded().mergeCursor).toMatchObject({ seedId: 1, heldIds: [] });
    await s.night();
    expect(s.seeds).toEqual([]);
    expect(s.recorded().mergeCursor).toMatchObject({ seedId: 2, heldIds: [] });
  });

  test('a failed merge stage keeps the previous position', async () => {
    process.env.RAPITAS_KB_SLEEP_MERGE_MAX_CLUSTERS = '1';
    const s = setup(3);
    await s.night();
    const before = s.recorded().mergeCursor;
    expect(before).not.toBeNull();
    s.fake.tables.knowledgeContradiction.findMany = async () => {
      throw new Error('read failed');
    };
    await s.night();
    expect(s.recorded().mergeCursor).toEqual(before);
  });
});
