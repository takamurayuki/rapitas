/**
 * sleep-recovery テスト
 *
 * Failures and interleavings found by the verifier (task 1607, F1–F3, F5):
 * a miss-streak check that failed after its outcome rows were committed is
 * recovered on the next run; a merged original that was later merged again is
 * not queued for embedding; a stale mark never overwrites an entry that was
 * merged away while git was being read; and clustering honours the deadline.
 */
import { describe, expect, test } from 'bun:test';
import { createFakeSleepDb } from './fake-sleep-db.test-support';
import { at, setup } from './outcome-fixture.test-support';
import { findMergeClusters } from './similar-merge-cluster';
import { runSimilarMerge, type MergeDeps } from './similar-merge';
import { execGit, runStaleReferenceCheck, type GitRunner } from './stale-reference';

const NOW = new Date('2026-11-30T01:00:00Z');

describe('miss streak recovery (F1)', () => {
  test('a streak check that failed once is recovered by the next run', async () => {
    const s = setup();
    s.entry(14);
    for (const id of [141, 142, 143]) {
      s.task(id);
      s.workerUse(id, 14);
      s.bounce(id, at('2026-11-29T11:00:00Z'));
    }
    const table = s.t.knowledgeReconsolidation;
    const original = table.findMany.bind(table);
    let failed = false;
    table.findMany = async (args) => {
      const ts = (args?.where as { triggerSource?: { startsWith?: string } } | undefined)
        ?.triggerSource?.startsWith;
      if (!failed && ts === 'sleep:outcome:k14:') {
        failed = true;
        throw new Error('db read failed');
      }
      return original(args);
    };
    const first = await s.run();
    expect(first.missStreakErrors).toBe(1);
    expect(first.toDormant).toBe(0);
    expect(
      table.rows.filter((r) => String(r.triggerSource).startsWith('sleep:outcome:')),
    ).toHaveLength(3);
    expect(s.t.knowledgeEntry.rows.find((r) => r.id === 14)?.forgettingStage).toBe('active');

    const again = await s.run();
    expect(again.applied).toBe(0);
    expect(again.toDormant).toBe(1);
    expect(s.t.knowledgeEntry.rows.find((r) => r.id === 14)?.forgettingStage).toBe('dormant');
  });
});

describe('merge patrol (F2)', () => {
  test('a merged entry that was itself merged away is not queued for embedding', async () => {
    const fake = createFakeSleepDb(NOW);
    fake.tables.knowledgeEntry.insert({
      id: 40,
      sourceType: 'consolidated',
      sourceId: 'sleep_merge:1,2',
      forgettingStage: 'archived',
      validationStatus: 'rejected',
      validationMethod: 'merged_into:50',
    });
    const embedded: number[] = [];
    const deps: MergeDeps = {
      summarize: async () => null,
      enqueueEmbed: async (e) => {
        embedded.push(e.id);
      },
      invalidateLexical: () => {},
      deleteEmbedding: () => {},
      loadEmbeddings: () => new Map(),
    };
    const res = await runSimilarMerge({
      db: fake.db,
      runTx: fake.runTx,
      now: NOW,
      deadline: Date.now() + 600_000,
      maxClusters: 10,
      minSimilarity: 0.92,
      deps,
    });
    expect(embedded).toEqual([]);
    expect(res.reembedded).toBe(0);
  });
});

describe('stale mark vs a concurrent merge (F3)', () => {
  test('an entry merged away while git is read keeps its merge pointer and stage', async () => {
    const fake = createFakeSleepDb(NOW);
    fake.tables.theme.insert({ id: 1, workingDirectory: '/repo', defaultBranch: 'develop' });
    fake.tables.knowledgeEntry.insert({
      id: 7,
      sourceType: 'agent_execution',
      title: 'K7',
      content: 'src/gone.ts を見る',
      contentHash: 'h7',
      themeId: 1,
    });
    const git: GitRunner = async (args) => {
      if (args[0] === 'ls-tree') {
        // Another process merges entry 7 while this one waits for git.
        const e = fake.tables.knowledgeEntry.rows.find((r) => r.id === 7);
        if (e)
          Object.assign(e, {
            forgettingStage: 'archived',
            validationStatus: 'rejected',
            validationMethod: 'merged_into:50',
          });
        return { code: 0, stdout: 'src/a.ts\n' };
      }
      return { code: 0, stdout: '' };
    };
    const res = await runStaleReferenceCheck({
      db: fake.db,
      now: NOW,
      deadline: Date.now() + 600_000,
      cursor: 0,
      maxEntries: 300,
      git,
    });
    const e = fake.tables.knowledgeEntry.rows.find((r) => r.id === 7);
    expect(res.marked).toBe(0);
    expect(e?.validationMethod).toBe('merged_into:50');
    expect(e?.forgettingStage).toBe('archived');
    expect(e?.validationStatus).toBe('rejected');
  });

  test('the default runner is exported for production use', () => {
    expect(typeof execGit).toBe('function');
  });
});

describe('merge clustering deadline (F5)', () => {
  test('a passed deadline stops clustering before any cluster is built', async () => {
    const vectors = new Map([
      [1, { embedding: [1, 0], model: 'm' }],
      [2, { embedding: [1, 0], model: 'm' }],
    ]);
    const c = [
      { id: 1, workspaceId: null, themeId: 1 },
      { id: 2, workspaceId: null, themeId: 1 },
    ];
    expect(await findMergeClusters(c, vectors, 0.9, 10, Date.now() - 1)).toEqual([]);
    expect(await findMergeClusters(c, vectors, 0.9, 10, Date.now() + 60_000)).toEqual([[1, 2]]);
  });
});
