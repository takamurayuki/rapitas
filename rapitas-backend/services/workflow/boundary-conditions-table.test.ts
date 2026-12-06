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
    name: 'a heading that only says 対象なし is invalid, not a way out of the table',
    plan: plan(`${BOUNDARY_HEADING}\n対象なし（純関数）`),
    status: 'invalid',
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
    status: 'invalid',
  },
  {
    name: 'a table in a later section is not read as the boundary table',
    plan: `${BOUNDARY_HEADING}\n対象なし（本文なし）\n\n## 別\n${HEAD}\n| a | b | c |`,
    status: 'invalid',
  },
  {
    name: 'prose that only mentions n/a is invalid: 該当なしとは判断できない',
    plan: plan(`${BOUNDARY_HEADING}
該当なしとは判断できない。空入力の検討が必要。`),
    status: 'invalid',
  },
  {
    name: 'prose that only mentions n/a is invalid: 対象なしではない。表はこ',
    plan: plan(`${BOUNDARY_HEADING}
対象なしではない。表はこれから作成する。`),
    status: 'invalid',
  },
  {
    name: 'prose that only mentions n/a is invalid: 各観点について「該当なし',
    plan: plan(`${BOUNDARY_HEADING}
各観点について「該当なし」と書けるか未確認。`),
    status: 'invalid',
  },
  {
    name: 'prose that only mentions n/a is invalid: 前回は対象なしとしたが、',
    plan: plan(`${BOUNDARY_HEADING}
前回は対象なしとしたが、今回は並行実行のテストが必要。`),
    status: 'invalid',
  },
  {
    name: 'n/a statement with several prose lines is invalid',
    plan: plan(`${BOUNDARY_HEADING}
対象なし（理由）
補足の文章`),
    status: 'invalid',
  },
  {
    name: 'fullwidth bar inside an ASCII row stays cell content: preserves-fullwidth-pipe',
    plan: plan(`${BOUNDARY_HEADING}
${HEAD}
| 全角の｜を入力 | 入力を保持する | preserves-fullwidth-pipe |`),
    status: 'ok',
    rows: [['全角の｜を入力', '入力を保持する', 'preserves-fullwidth-pipe']],
  },
  {
    name: 'fullwidth bar inside an ASCII row stays cell content: returns-fullwidth-pipe',
    plan: plan(`${BOUNDARY_HEADING}
${HEAD}
| 記号を変換 | ｜を返す | returns-fullwidth-pipe |`),
    status: 'ok',
    rows: [['記号を変換', '｜を返す', 'returns-fullwidth-pipe']],
  },
  {
    name: 'fullwidth bar inside an ASCII row stays cell content: handles-fullwidth-pipe',
    plan: plan(`${BOUNDARY_HEADING}
${HEAD}
| A｜B を入力 | 1文字列として扱う | handles-fullwidth-pipe |`),
    status: 'ok',
    rows: [['A｜B を入力', '1文字列として扱う', 'handles-fullwidth-pipe']],
  },
  {
    name: 'a cell that only starts with 該当なし is still a row that needs a test',
    plan: plan(`${BOUNDARY_HEADING}
${HEAD}
| 空 | 該当なしとは言えず空を返す | t-empty |`),
    status: 'ok',
    rows: [['空', '該当なしとは言えず空を返す', 't-empty']],
  },
  {
    name: 'n/a cell accepted: half-width space before reason',
    plan: plan(`${BOUNDARY_HEADING}
${HEAD}
| 空 | 空を返す | t-empty |
| 順序 | 該当なし (no shared state) | なし |`),
    status: 'ok',
    rows: [['空', '空を返す', 't-empty']],
    na: 1,
  },
  {
    name: 'n/a cell accepted: space before fullwidth reason',
    plan: plan(`${BOUNDARY_HEADING}
${HEAD}
| 空 | 空を返す | t-empty |
| 順序 | 該当なし （共有状態なし） | なし |`),
    status: 'ok',
    rows: [['空', '空を返す', 't-empty']],
    na: 1,
  },
  {
    name: 'n/a cell accepted: fullwidth space before reason',
    plan: plan(`${BOUNDARY_HEADING}
${HEAD}
| 空 | 空を返す | t-empty |
| 順序 | 該当なし　（順序なし） | なし |`),
    status: 'ok',
    rows: [['空', '空を返す', 't-empty']],
    na: 1,
  },
  {
    name: 'n/a cell rejected: no reason keeps the row under test',
    plan: plan(`${BOUNDARY_HEADING}
${HEAD}
| 空 | 空を返す | t-empty |
| 順序 | 該当なし | なし |`),
    status: 'ok',
    rows: [
      ['空', '空を返す', 't-empty'],
      ['順序', '該当なし', 'なし'],
    ],
  },
  {
    name: 'n/a cell accepted: fullwidth parentheses',
    plan: plan(`${BOUNDARY_HEADING}
${HEAD}
| 空 | 空を返す | t-empty |
| 順序 | 該当なし（理由） | なし |`),
    status: 'ok',
    rows: [['空', '空を返す', 't-empty']],
    na: 1,
  },
  {
    name: 'n/a cell rejected: reason text after the parenthesis',
    plan: plan(`${BOUNDARY_HEADING}
${HEAD}
| 順序 | 該当なし（無し）とは言えない | t |`),
    status: 'ok',
    rows: [['順序', '該当なし（無し）とは言えない', 't']],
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

describe('a n/a cell must carry its reason', () => {
  const cases = ['該当なし', '該当なし ', '該当なし（）', '該当なし()', '該当なし（ ）'];
  for (const cell of cases) {
    test(`"${cell}" is not an exemption from the row's test`, () => {
      const r = parseBoundaryConditions(
        `${BOUNDARY_HEADING}\n${HEAD}\n| 順序 | ${cell} | t-order |`,
      );
      expect(r.status).toBe('ok');
      expect(r.rows.map((x) => x.test)).toEqual(['t-order']);
      expect(r.notApplicableRows.length).toBe(0);
    });
  }
});

describe('fenced code blocks are neither heading, table nor section end', () => {
  const ROW = '| a | b | c |';
  for (const f of ['```', '~~~', '````']) {
    const close = f;
    test(`${f}: a heading and table only inside a fence are absent`, () => {
      const p = `# 計画\n${f}\n${BOUNDARY_HEADING}\n${HEAD}\n${ROW}\n${close}\n`;
      expect(parseBoundaryConditions(p).status).toBe('absent');
    });
    test(`${f}: a fenced example table before the real one is skipped`, () => {
      const p = `${BOUNDARY_HEADING}\n${f}\n| 入力や状況 | 期待する振る舞い | 確かめるテストの名前 |\n| - | - | - |\n| x | y | z |\n${close}\n${HEAD}\n${ROW}`;
      const r = parseBoundaryConditions(p);
      expect(r.status).toBe('ok');
      expect(r.rows.map((x) => x.condition)).toEqual(['a']);
    });
    test(`${f}: a fenced heading does not end the section`, () => {
      const p = `${BOUNDARY_HEADING}\n${f}\n## 例\n${close}\n${HEAD}\n${ROW}`;
      const r = parseBoundaryConditions(p);
      expect(r.status).toBe('ok');
      expect(r.rows.length).toBe(1);
    });
    test(`${f}: a fenced boundary heading before the real one is skipped`, () => {
      const p = `${f}\n${BOUNDARY_HEADING}\n${close}\n${BOUNDARY_HEADING}\n${HEAD}\n${ROW}`;
      expect(parseBoundaryConditions(p).rows.length).toBe(1);
    });
  }
  test('an unclosed fence hides everything after it', () => {
    const p = `${BOUNDARY_HEADING}\n\`\`\`\n${HEAD}\n${'| a | b | c |'}`;
    expect(parseBoundaryConditions(p).status).toBe('invalid');
  });
  test('a shorter or different-char line does not close a fence', () => {
    const p = `${BOUNDARY_HEADING}\n\`\`\`\`\n\`\`\`\n~~~\n${HEAD}\n| a | b | c |`;
    expect(parseBoundaryConditions(p).status).toBe('invalid');
  });
});
