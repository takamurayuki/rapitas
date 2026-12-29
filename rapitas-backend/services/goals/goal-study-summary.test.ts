/**
 * goal-study-summary.test
 *
 * The six aggregation scenes: the newest three results per kind, the pass line
 * judged on the latest one, and the field missed most across those three.
 */
import { describe, expect, test } from 'bun:test';
import type { StudyConfig } from './goal-study-config';
import { loadStudySummary, summarizeStudy, type StudyResultRow } from './goal-study-summary';

const config: StudyConfig = {
  kinds: [{ id: 'a', name: '科目A', passingScore: 60, maxScore: 100 }],
  fields: [
    { id: 'net', name: 'ネットワーク' },
    { id: 'db', name: 'データベース' },
  ],
};

function result(
  id: number,
  solvedOn: string,
  score: number,
  mistakes: Record<string, number> = {},
  kindId = 'a',
): StudyResultRow {
  return {
    id,
    taskId: null,
    kindId,
    score,
    solvedOn,
    mistakes: Object.entries(mistakes).map(([fieldId, n]) => ({ fieldId, count: n })),
  };
}

const first = (cfg: StudyConfig, rows: StudyResultRow[]) => summarizeStudy(cfg, rows)[0];

describe('summarizeStudy', () => {
  test('場面1: 結果が0件なら、まだ結果がありませんと返す', () => {
    expect(first(config, [])).toEqual({
      id: 'a',
      name: '科目A',
      passingScore: 60,
      maxScore: 100,
      recent: [],
      status: 'none',
      statusText: 'まだ結果がありません',
      weakestField: null,
    });
  });

  test('場面2: 1件が合格ライン以上なら、その1件と合格ライン以上を返す', () => {
    const kind = first(config, [result(1, '2026-12-01', 62)]);
    expect(kind.recent).toEqual([{ id: 1, taskId: null, score: 62, solvedOn: '2026-12-01' }]);
    expect(kind.status).toBe('pass');
    expect(kind.statusText).toBe('合格ライン以上');
  });

  test('合格ラインちょうどは合格ライン以上になる', () => {
    expect(first(config, [result(1, '2026-12-01', 60)]).status).toBe('pass');
    expect(first(config, [result(1, '2026-12-01', 59)]).status).toBe('below');
  });

  test('場面3: 4件なら解いた日が新しい3件だけを返す', () => {
    const rows = [
      result(1, '2026-12-03', 70),
      result(2, '2026-12-01', 10, { db: 99 }),
      result(3, '2026-12-04', 80),
      result(4, '2026-12-02', 65),
    ];
    const kind = first(config, rows);
    expect(kind.recent.map((r) => [r.solvedOn, r.score])).toEqual([
      ['2026-12-04', 80],
      ['2026-12-03', 70],
      ['2026-12-02', 65],
    ]);
    // The dropped fourth result's mistakes do not count.
    expect(kind.weakestField).toBeNull();
  });

  test('場面4: 直近がライン未満なら、直近は合格ライン未満と返す', () => {
    const kind = first(config, [
      result(1, '2026-12-03', 40),
      result(2, '2026-12-01', 90),
      result(3, '2026-12-02', 80),
    ]);
    expect(kind.recent.map((r) => r.score)).toEqual([40, 80, 90]);
    expect(kind.status).toBe('below');
    expect(kind.statusText).toBe('直近は合格ライン未満');
  });

  test('場面5: 間違いが同数なら一覧で先の分野を返す', () => {
    // The field listed first is missed only on the oldest day, so picking the
    // field met first from the newest result would answer db and fail here.
    const rows = [
      result(2, '2026-12-02', 40, { db: 1 }),
      result(1, '2026-12-01', 70, { net: 3 }),
      result(3, '2026-12-03', 55, { db: 2 }),
    ];
    const kind = first(config, rows);
    expect(kind.recent.map((r) => [r.solvedOn, r.score])).toEqual([
      ['2026-12-03', 55],
      ['2026-12-02', 40],
      ['2026-12-01', 70],
    ]);
    expect(kind.status).toBe('below');
    expect(kind.weakestField).toEqual({ id: 'net', name: 'ネットワーク', count: 3 });
    // The same results with the list reversed: the list order decides the tie.
    const reversed = first({ ...config, fields: [...config.fields].reverse() }, rows);
    expect(reversed.weakestField).toEqual({ id: 'db', name: 'データベース', count: 3 });
  });

  test('場面6: 分野の一覧が空なら分野を返さない', () => {
    const kind = first({ ...config, fields: [] }, [result(1, '2026-12-01', 50, { net: 5 })]);
    expect(kind.weakestField).toBeNull();
  });

  test('間違いがすべて0なら分野を返さない', () => {
    const kind = first(config, [result(1, '2026-12-01', 50, { net: 0, db: 0 })]);
    expect(kind.weakestField).toBeNull();
  });

  test('同じ日の結果は後に登録したものを先にする', () => {
    const kind = first(config, [
      result(2, '2026-12-01', 20),
      result(4, '2026-12-01', 40),
      result(1, '2026-12-01', 10),
      result(3, '2026-12-01', 30),
    ]);
    expect(kind.recent.map((r) => r.id)).toEqual([4, 3, 2]);
  });

  test('外した種類の結果は集計に出さず、外した分野の間違いは数えない', () => {
    const kinds = summarizeStudy(config, [
      result(1, '2026-12-01', 90, {}, 'gone'),
      result(2, '2026-12-01', 50, { removed: 9, db: 1 }),
    ]);
    expect(kinds).toHaveLength(1);
    expect(kinds[0].recent.map((r) => r.id)).toEqual([2]);
    expect(kinds[0].weakestField).toEqual({ id: 'db', name: 'データベース', count: 1 });
  });
});

describe('loadStudySummary', () => {
  test('壊れた保存内容は空とみなさず失敗にする', async () => {
    const db = {
      project: { findUnique: async () => ({ id: 1, workspaceId: null }) },
      goalStudyConfig: {
        findUnique: async () => ({ kindsJson: '{broken', fieldsJson: '[]' }),
        upsert: async () => ({ kindsJson: '[]', fieldsJson: '[]' }),
      },
      goalStudyResult: { findMany: async () => [] },
      pomodoroSession: { findMany: async () => [] },
    };
    await expect(loadStudySummary(db, 1, new Date())).rejects.toThrow();
  });
});
