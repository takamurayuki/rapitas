/**
 * facet-index テスト
 *
 * 構造の索引の導出（懸念の sourceId を使わない、ファイルとディレクトリ、ゲート、質問の種類）、
 * 未索引の行を候補に残すこと、一致0件なら絞り込まないこと、2回続けて索引しても行が増えないことを確かめる。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Database } from 'bun:sqlite';
import {
  deriveFacets,
  gateOfCause,
  indexPendingFacets,
  openFacetDb,
  pathFacets,
  resolveCandidates,
  type FacetReadDb,
  type FacetSourceRow,
} from './facet-index';

const opened: { db: Database; dir: string }[] = [];
function tempDb(): Database {
  const dir = mkdtempSync(join(tmpdir(), 'facet-'));
  const db = openFacetDb(join(dir, 'f.db'));
  opened.push({ db, dir });
  return db;
}
afterEach(() => {
  for (const o of opened.splice(0)) {
    o.db.close();
    try {
      rmSync(o.dir, { recursive: true, force: true });
    } catch {
      // NOTE: Windows may keep the WAL file locked briefly; temp dirs are best-effort.
    }
  }
});

function row(over: Partial<FacetSourceRow> & { id: number }): FacetSourceRow {
  return {
    sourceType: 'task_pattern',
    sourceId: null,
    themeId: null,
    taskId: null,
    tags: '[]',
    sourceRef: null,
    ...over,
  };
}

describe('deriveFacets', () => {
  test('テーマ・タスク・ファイル/ディレクトリ・質問の種類・ゲートを作る', () => {
    const f = deriveFacets(row({ id: 1, themeId: 3, taskId: 9 }), {
      files: ['rapitas-backend/services/memory/rag/search.ts'],
      questionKinds: ['execution_continuation'],
      gates: ['verify'],
    });
    expect(f).toContainEqual({ type: 'theme', value: '3' });
    expect(f).toContainEqual({ type: 'task', value: '9' });
    expect(f).toContainEqual({
      type: 'file',
      value: 'rapitas-backend/services/memory/rag/search.ts',
    });
    expect(f).toContainEqual({ type: 'dir', value: 'rapitas-backend/services/memory/rag' });
    expect(f).toContainEqual({ type: 'dir', value: 'rapitas-backend/services/memory' });
    expect(f).toContainEqual({ type: 'question_kind', value: 'execution_continuation' });
    expect(f).toContainEqual({ type: 'gate', value: 'verify' });
  });

  test('懸念の sourceId task_<id> は起票先なのでタスクに使わない', () => {
    const f = deriveFacets(row({ id: 2, sourceType: 'concern', sourceId: 'task_77' }));
    expect(f.find((x) => x.type === 'task')).toBeUndefined();
    const g = deriveFacets(row({ id: 3, sourceType: 'distilled_procedure', sourceId: 'task_77' }));
    expect(g).toContainEqual({ type: 'task', value: '77' });
  });

  test('懸念の loc: タグと sourceRef のパスを使う', () => {
    const f = deriveFacets(
      row({ id: 4, tags: '["loc:services/a/b.ts:12"]', sourceRef: 'routes/x/y.ts' }),
    );
    expect(f).toContainEqual({ type: 'file', value: 'services/a/b.ts' });
    expect(f).toContainEqual({ type: 'file', value: 'routes/x/y.ts' });
    expect(deriveFacets(row({ id: 5, sourceRef: '監督の教訓 2026-11-28' }))).toEqual([]);
  });

  test('glob はディレクトリだけにする', () => {
    expect(pathFacets('rapitas-backend/services/assistant/evidence/**')).toEqual([
      { type: 'dir', value: 'rapitas-backend/services/assistant/evidence' },
      { type: 'dir', value: 'rapitas-backend/services/assistant' },
    ]);
  });

  test('ゲートの写像', () => {
    expect(gateOfCause('verify_repair')).toBe('verify');
    expect(gateOfCause('diff_review_failed')).toBe('diff_review');
    expect(gateOfCause('ci_repair_no_diff')).toBe('ci');
    expect(gateOfCause('presave_rejected')).toBe('presave');
    expect(gateOfCause('file_saved:plan')).toBeNull();
  });
});

function fakeDb(rows: FacetSourceRow[]): FacetReadDb {
  return {
    knowledgeEntry: {
      findMany: async (args: unknown) => {
        const ids = (args as { where: { id: { in: number[] } } }).where.id.in;
        return rows.filter((r) => ids.includes(r.id));
      },
    },
    workflowFile: {
      findMany: async () => [
        {
          taskId: 9,
          content: '```json:plan-declaration\n{"version":1,"files":["services/q/a.ts"]}\n```',
        },
      ],
    },
    workflowTransition: {
      findMany: async () => [
        { taskId: 9, cause: 'verify_repair', metadata: '{}' },
        { taskId: 9, cause: 'question_resolved', metadata: '{"kind":"spec_change"}' },
      ],
    },
  };
}

describe('indexPendingFacets / resolveCandidates', () => {
  test('未索引の行だけを ID 順に上限まで処理し、2回続けても行が増えない', async () => {
    const store = tempDb();
    const rows = [row({ id: 1, taskId: 9 }), row({ id: 2, themeId: 4 }), row({ id: 3 })];
    const db = fakeDb(rows);
    expect(await indexPendingFacets({ db, store, allIds: [3, 1, 2], limit: 2 })).toBe(2);
    const count = () =>
      (store.query('SELECT COUNT(*) AS n FROM knowledge_facets').get() as { n: number }).n;
    const first = count();
    expect(await indexPendingFacets({ db, store, allIds: [1, 2, 3], limit: 2 })).toBe(1);
    const second = count();
    expect(await indexPendingFacets({ db, store, allIds: [1, 2, 3], limit: 2 })).toBe(0);
    expect(count()).toBe(second);
    expect(second).toBeGreaterThanOrEqual(first);
    // task 9 picked up its plan file, gate and question kind
    const r = resolveCandidates(store, [{ type: 'gate', value: 'verify' }], [1, 2, 3]);
    expect([...(r.candidateIds ?? [])]).toEqual([1]);
    const k = resolveCandidates(store, [{ type: 'question_kind', value: 'spec_change' }], [1]);
    expect(k.candidateIds?.has(1)).toBe(true);
  });

  test('一致する行 ∪ 未索引の行（統合知識など）を候補にする', async () => {
    const store = tempDb();
    await indexPendingFacets({
      db: fakeDb([row({ id: 1, themeId: 4 }), row({ id: 2, themeId: 5 })]),
      store,
      allIds: [1, 2],
      limit: 50,
    });
    // id 99 is a consolidated entry that has not been indexed yet
    const r = resolveCandidates(
      store,
      [
        { type: 'theme', value: '4' },
        { type: 'file', value: 'nope.ts' },
      ],
      [1, 2, 99],
    );
    expect([...(r.candidateIds ?? [])].sort()).toEqual([1, 99]);
    expect(r.matchedTypes.get(1)).toBe(1);
  });

  test('一致が0件なら絞り込まない（null）', async () => {
    const store = tempDb();
    await indexPendingFacets({
      db: fakeDb([row({ id: 1, themeId: 4 })]),
      store,
      allIds: [1],
      limit: 5,
    });
    const r = resolveCandidates(store, [{ type: 'theme', value: '8' }], [1, 2]);
    expect(r.candidateIds).toBeNull();
    expect(resolveCandidates(store, [], [1]).candidateIds).toBeNull();
  });
});

describe('resolveCandidates — 有効な ID との交差（task 1606 R3）', () => {
  test('索引に残った取り消し済み・古い ID は候補に戻さない', async () => {
    const store = tempDb();
    await indexPendingFacets({
      db: fakeDb([row({ id: 1, themeId: 4 }), row({ id: 2, themeId: 4 })]),
      store,
      allIds: [1, 2],
      limit: 50,
    });
    // id 2 has since been rejected, so it is no longer in the eligible ids
    const r = resolveCandidates(store, [{ type: 'theme', value: '4' }], [1]);
    expect([...(r.candidateIds ?? [])]).toEqual([1]);
    expect(r.matchedTypes.has(2)).toBe(false);
  });

  test('一致した ID が全て無効なら絞り込まない（null）', async () => {
    const store = tempDb();
    await indexPendingFacets({
      db: fakeDb([row({ id: 2, themeId: 4 })]),
      store,
      allIds: [2],
      limit: 5,
    });
    expect(resolveCandidates(store, [{ type: 'theme', value: '4' }], [1]).candidateIds).toBeNull();
  });
});
