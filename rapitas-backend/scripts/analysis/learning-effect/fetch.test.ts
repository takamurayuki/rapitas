/**
 * learning-effect fetch テスト
 *
 * 受入条件2: 読み取りが1件でも失敗・不完全なら例外にする。偽の fetch を使う。
 */
import { describe, expect, it } from 'bun:test';
import { fetchSnapshot } from './fetch';
import { AS_OF, BASE, fakeFetch, fixtureRoutes, knowledge, page } from './learning-effect.fixture';

const DESC = '/knowledge?sortBy=createdAt&sortOrder=desc';
const PLAY = '/knowledge?sourceType=playbook';
const at = (n: number) => `${PLAY}&page=${n}&limit=100`;
const desc = (n: number) => `${DESC}&page=${n}&limit=100`;

/** `count` rows with consecutive ids. */
const rows = (from: number, count: number, createdAt = '2026-10-01T00:00:00Z') =>
  Array.from({ length: count }, (_, i) => knowledge(from + i, 'playbook', 'task_1', createdAt));

describe('fetchSnapshot', () => {
  it('子の子のタスクまで辿り、その遷移も読む', async () => {
    const snapshot = await fetchSnapshot(BASE, AS_OF, fakeFetch(fixtureRoutes()));
    expect(snapshot.tasks.map((t) => t.id).sort()).toEqual([1, 2, 3]);
    expect(snapshot.transitions.map((t) => t.taskId).sort()).toEqual([1, 3]);
  });

  it('基準時刻以降の知識は使わず、個別対象外は総数との差にする', async () => {
    const snapshot = await fetchSnapshot(BASE, AS_OF, fakeFetch(fixtureRoutes()));
    expect(snapshot.supervisorLessons.map((k) => k.id)).toEqual([11]);
    expect(snapshot.playbooks.map((k) => k.id)).toEqual([12]);
    // total 5 - 基準時刻以降の1件 - 監督の教訓1件 - 手順書1件
    expect(snapshot.otherKnowledgeCount).toBe(2);
  });

  it('2ページに分かれた知識を最後まで読む', async () => {
    const routes = fixtureRoutes();
    routes[at(1)] = page(rows(1000, 100), 101);
    routes[at(2)] = page(rows(1100, 1), 101);
    // The all-knowledge total has to cover the playbooks.
    routes[desc(1)] = page(rows(1000, 100), 110);
    const snapshot = await fetchSnapshot(BASE, AS_OF, fakeFetch(routes));
    expect(snapshot.playbooks).toHaveLength(101);
    // total 110 - 手順書101件 - 監督の教訓1件
    expect(snapshot.otherKnowledgeCount).toBe(8);
  });

  it('基準時刻以降だけの1ページ目は、2ページ目まで読んで数える', async () => {
    const routes = fixtureRoutes();
    routes[desc(1)] = page(rows(2000, 100, '2026-12-05T02:00:00Z'), 105);
    routes[desc(2)] = page(rows(2100, 5), 105);
    const snapshot = await fetchSnapshot(BASE, AS_OF, fakeFetch(routes));
    // total 105 - 基準時刻以降の100件 - 監督の教訓1件 - 手順書1件
    expect(snapshot.otherKnowledgeCount).toBe(3);
  });

  const stalled: Array<[string, Record<string, unknown>]> = [
    [
      '同じページが繰り返し返る(手順書)',
      { [at(1)]: page(rows(1000, 100), 150), [at(2)]: page(rows(1000, 50), 150) },
    ],
    [
      '同じページが繰り返し返る(全体の知識)',
      {
        [desc(1)]: page(rows(2000, 100, '2026-12-05T02:00:00Z'), 150),
        [desc(2)]: page(rows(2000, 50, '2026-12-05T02:00:00Z'), 150),
      },
    ],
    [
      '読み取り中に総数が減る',
      { [at(1)]: page(rows(1000, 100), 102), [at(2)]: page(rows(1100, 1), 101) },
    ],
    [
      '全体の知識のページ間で一部の行が重複する',
      {
        [desc(1)]: page(rows(2000, 100, '2026-12-05T02:00:00Z'), 150),
        // 49 rows of page 1 again, plus one old row that ends the reading.
        [desc(2)]: page([...rows(2051, 49, '2026-12-05T02:00:00Z'), ...rows(2100, 1)], 150),
      },
    ],
    [
      '手順書のページ間で1件だけ重複する',
      {
        [at(1)]: page(rows(1000, 100), 102),
        [at(2)]: page([...rows(1099, 1), ...rows(1100, 1)], 102),
        [desc(1)]: page(rows(1000, 100), 110),
      },
    ],
    [
      '読み取り中に総数が増える',
      {
        [at(1)]: page(rows(1000, 100), 101),
        [at(2)]: page(rows(1100, 2), 102),
        [desc(1)]: page(rows(1000, 100), 110),
      },
    ],
    ['全体の知識が total より少ない空ページ', { [desc(1)]: page([], 5) }],
    ['全体の知識の1ページ目が欠けている', { [desc(1)]: page(rows(2000, 3), 5) }],
    ['1件あるのに total が0', { [at(1)]: page(rows(1000, 1), 0) }],
    ['同じ id が2回入っている', { [at(1)]: page([...rows(1000, 1), ...rows(1000, 1)]) }],
    ['作成日時が読めない知識', { [at(1)]: page([knowledge(1, 'playbook', 't', 'x')]) }],
    ['total が負', { [at(1)]: page([], -1) }],
    [
      '作成日時が読めない遷移',
      {
        '/workflow/tasks/1/transitions': {
          success: true,
          count: 1,
          transitions: [{ id: 1, cause: 'ci_repair', createdAt: null }],
        },
      },
    ],
    [
      '同じ遷移が2回入っている',
      {
        '/workflow/tasks/1/transitions': {
          success: true,
          count: 2,
          transitions: [1, 1].map((id) => ({
            id,
            cause: 'ci_repair',
            createdAt: '2026-11-30T00:00:00Z',
          })),
        },
      },
    ],
  ];

  it.each(stalled)('%s なら例外', async (_name, over) => {
    const routes = { ...fixtureRoutes(), ...over };
    await expect(fetchSnapshot(BASE, AS_OF, fakeFetch(routes))).rejects.toThrow();
  });

  const broken: Array<[string, string, unknown]> = [
    ['HTTP エラー', '/workflow/tasks/3/transitions', undefined],
    ['success でない', '/workflow/tasks/1/transitions', { success: false }],
    [
      'count と配列長の不一致',
      '/workflow/tasks/1/transitions',
      { success: true, count: 2, transitions: [] },
    ],
    ['タスク一覧が配列でない', '/tasks', { error: 'x' }],
    ['子タスクの取得が別物', '/tasks/2', { error: 'x' }],
    [
      '知識の読み取り数が total に届かない',
      '/knowledge?sourceType=playbook&page=1&limit=100',
      { entries: [], total: 1 },
    ],
  ];

  it.each(broken)('%s なら例外', async (_name, path, body) => {
    const routes = fixtureRoutes();
    if (body === undefined) delete routes[path];
    else routes[path] = body;
    await expect(fetchSnapshot(BASE, AS_OF, fakeFetch(routes))).rejects.toThrow();
  });
});
