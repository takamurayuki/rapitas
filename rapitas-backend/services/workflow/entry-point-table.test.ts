/**
 * entry-point-table.test
 *
 * Reading the plan's `## 本番の入口` table: status, column resolution, fences, n/a rows.
 */
import { describe, expect, test } from 'bun:test';
import { parseEntryPoints } from './entry-point-table';

const HEAD = '| 部品 | 本番の入口 | 確かめるテストの名前 |\n| --- | --- | --- |\n';
const ROW = '| foo() | routes/x.ts の POST /x | foo is called from POST /x |\n';
const plan = (body: string, heading = '## 本番の入口') => `# 計画\n\n${heading}\n${body}\n## 次\n`;

describe('parseEntryPoints', () => {
  test('absent plan returns absent without throwing', () => {
    for (const p of [null, undefined, '', '# 計画'])
      expect(parseEntryPoints(p).status).toBe('absent');
  });

  test('single row table yields ok', () => {
    const r = parseEntryPoints(plan(HEAD + ROW));
    expect(r.status).toBe('ok');
    expect(r.rows).toEqual([
      { component: 'foo()', entry: 'routes/x.ts の POST /x', test: 'foo is called from POST /x' },
    ]);
  });

  test('heading without table is invalid', () => {
    expect(parseEntryPoints(plan('本文だけ')).status).toBe('invalid');
  });

  test('columns resolved by name and a missing column is invalid', () => {
    const swapped =
      '| 確かめるテストの名前 | 部品 | 本番の入口 |\n| - | - | - |\n| t1 | c1 | e1 |\n';
    expect(parseEntryPoints(plan(swapped)).rows[0]).toEqual({
      component: 'c1',
      entry: 'e1',
      test: 't1',
    });
    expect(parseEntryPoints(plan('| 部品 | 本番の入口 |\n| - | - |\n| a | b |')).status).toBe(
      'invalid',
    );
  });

  test('all rows not-applicable', () => {
    const r = parseEntryPoints(plan(`${HEAD}| なし | 該当なし（部品を作らない） | なし |`));
    expect(r.status).toBe('not-applicable');
    expect(r.notApplicableRows).toHaveLength(1);
  });

  test('bare 該当なし without a reason still needs a test', () => {
    expect(parseEntryPoints(plan(`${HEAD}| a | 該当なし | t |`)).status).toBe('ok');
  });

  test('fullwidth and escaped pipes', () => {
    const fw = '｜部品｜本番の入口｜確かめるテストの名前｜\n｜-｜-｜-｜\n｜c｜e｜t｜\n';
    expect(parseEntryPoints(plan(fw)).rows[0].entry).toBe('e');
    const esc = `${HEAD}| a\\|b | e | t |`;
    expect(parseEntryPoints(plan(esc)).rows[0].component).toBe('a|b');
  });

  test('fenced example table is ignored', () => {
    const fenced = `# 計画\n\n\`\`\`\n## 本番の入口\n${HEAD}${ROW}\`\`\`\n`;
    expect(parseEntryPoints(fenced).status).toBe('absent');
  });

  test('heading trimmed but not fuzzy matched', () => {
    expect(parseEntryPoints(plan(HEAD + ROW, '##   本番の入口  ')).status).toBe('ok');
    expect(parseEntryPoints(plan(HEAD + ROW, '## 本番の入口一覧')).status).toBe('absent');
  });

  test('crlf plan parses like lf', () => {
    const lf = plan(HEAD + ROW);
    expect(parseEntryPoints(lf.replace(/\n/g, '\r\n'))).toEqual(parseEntryPoints(lf));
  });
});
