/**
 * boundary-conditions-table.test
 *
 * Fixes how the plan's `## 境界条件` table is read: by column name, tolerant of
 * column order, width/spacing variants, N/A rows, and a missing or broken table.
 */
import { describe, expect, test } from 'bun:test';
import { BOUNDARY_HEADING, parseBoundaryConditions } from './boundary-conditions-table';

const HEAD = '| 入力や状況 | 期待する振る舞い | 確かめるテストの名前 |\n| --- | --- | --- |';

const plan = (body: string) => `# 計画\n\n${body}\n\n## 次\n本文`;

type Case = {
  name: string;
  plan: string | null | undefined;
  status: string;
  rows?: Array<[string, string, string]>;
  na?: number;
};

const CASES: Case[] = [
  { name: 'parseBoundaryConditions returns absent for empty plan', plan: '', status: 'absent' },
  { name: 'absent for null plan', plan: null, status: 'absent' },
  { name: 'absent for undefined plan', plan: undefined, status: 'absent' },
  { name: 'absent when the heading is missing', plan: '# 計画\n| a | b |', status: 'absent' },
  {
    name: 'parseBoundaryConditions resolves columns by name',
    plan: plan(
      `${BOUNDARY_HEADING}\n| 確かめるテストの名前 | 入力や状況 | 期待する振る舞い |\n| - | - | - |\n| T1 | 空 | 例外なし |`,
    ),
    status: 'ok',
    rows: [['空', '例外なし', 'T1']],
  },
  {
    name: 'parseBoundaryConditions flags missing column as invalid',
    plan: plan(`${BOUNDARY_HEADING}\n| 入力や状況 | 期待する振る舞い |\n| - | - |\n| 空 | 無し |`),
    status: 'invalid',
  },
  {
    name: 'invalid when the heading has no table and no n/a statement',
    plan: plan(`${BOUNDARY_HEADING}\n考えていません`),
    status: 'invalid',
  },
  {
    name: 'not-applicable for a heading that only says 対象なし',
    plan: plan(`${BOUNDARY_HEADING}\n対象なし（純関数）`),
    status: 'not-applicable',
  },
  {
    name: 'parseBoundaryConditions marks all-n/a table',
    plan: plan(`${BOUNDARY_HEADING}\n${HEAD}\n| 同時操作 | 該当なし（共有状態なし） | なし |`),
    status: 'not-applicable',
    na: 1,
  },
  {
    name: 'parseBoundaryConditions separates n/a rows',
    plan: plan(
      `${BOUNDARY_HEADING}\n${HEAD}\n| 空 | 空を返す | t-empty |\n| 順序 | 該当なし（順序なし） | なし |`,
    ),
    status: 'ok',
    rows: [['空', '空を返す', 't-empty']],
    na: 1,
  },
  {
    name: 'parseBoundaryConditions normalizes header text',
    plan: plan(
      `${BOUNDARY_HEADING}\n|　入力や状況　|期待する 振る舞い|確かめるテストの名前 |\n| - | - | - |\n| a | b | c |`,
    ),
    status: 'ok',
    rows: [['a', 'b', 'c']],
  },
  {
    name: 'parseBoundaryConditions handles fullwidth pipe and empty cells',
    plan: plan(
      `${BOUNDARY_HEADING}\n｜入力や状況｜期待する振る舞い｜確かめるテストの名前｜\n｜---｜---｜---｜\n｜全角｜｜t｜`,
    ),
    status: 'ok',
    rows: [['全角', '', 't']],
  },
  {
    name: 'parseBoundaryConditions heading level and duplicates (### accepted)',
    plan: plan(`### 境界条件\n${HEAD}\n| a | b | c |`),
    status: 'ok',
    rows: [['a', 'b', 'c']],
  },
  {
    name: 'duplicates: only the first heading is read',
    plan: plan(
      `${BOUNDARY_HEADING}\n${HEAD}\n| a | b | c |\n\n${BOUNDARY_HEADING}\n${HEAD}\n| x | y | z |`,
    ),
    status: 'ok',
    rows: [['a', 'b', 'c']],
  },
  {
    name: 'parseBoundaryConditions accepts CRLF',
    plan: plan(`${BOUNDARY_HEADING}\n${HEAD}\n| a | b | c |`).replace(/\n/g, '\r\n'),
    status: 'ok',
    rows: [['a', 'b', 'c']],
  },
  {
    name: 'extra columns are ignored and short rows are padded',
    plan: plan(
      `${BOUNDARY_HEADING}\n| メモ | 入力や状況 | 期待する振る舞い | 確かめるテストの名前 |\n| - | - | - | - |\n| m | a | b |`,
    ),
    status: 'ok',
    rows: [['a', 'b', '']],
  },
  {
    name: 'a top-level heading after the section ends it',
    plan: `${BOUNDARY_HEADING}\n対象なし\n\n# 付録\n${HEAD}\n| a | b | c |`,
    status: 'not-applicable',
  },
  {
    name: 'a table in a later section is not read as the boundary table',
    plan: `${BOUNDARY_HEADING}\n本文のみ。対象なし\n\n## 別\n${HEAD}\n| a | b | c |`,
    status: 'not-applicable',
  },
];

describe('parseBoundaryConditions (case table)', () => {
  for (const c of CASES) {
    test(c.name, () => {
      const r = parseBoundaryConditions(c.plan);
      expect(r.status).toBe(c.status as never);
      expect(r.rows.map((x) => [x.condition, x.expected, x.test])).toEqual(c.rows ?? []);
      expect(r.notApplicableRows.length).toBe(c.na ?? 0);
    });
  }
});
