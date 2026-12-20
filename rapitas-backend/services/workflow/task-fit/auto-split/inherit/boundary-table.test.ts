/**
 * boundary-table.test
 *
 * The five rows of the task's boundary table, and the parser's edges: what a
 * child inherits from the parent's `## 境界の表` (#1936).
 */
import { describe, it, expect } from 'bun:test';
import {
  BOUNDARY_TABLE_CRITERION,
  inheritBoundaryTable,
  withBoundaryCriterion,
} from './boundary-table';

const TABLE = [
  '| 場合 | 結果 |',
  '| --- | --- |',
  '| A行 | a結果 |',
  '| B行 | b結果 |',
  '| C行 | c結果 |',
];
const body = (...lines: string[]) =>
  ['## 事実', 'x', '', '## 境界の表', ...lines, '', '## 次'].join('\n');
const parent = body(...TABLE);

describe('boundary table rows', () => {
  it('boundary table row 1: specified rows are copied with one criterion', () => {
    const got = inheritBoundaryTable(7, parent, [1, 3])!;
    expect(got.section).toContain('## 境界の表（元のタスク #7 から引き継ぎ）');
    expect(got.section).toContain('| A行 | a結果 |');
    expect(got.section).toContain('| C行 | c結果 |');
    expect(got.section).not.toContain('B行');
    expect(got.section).toContain('| --- | --- |');
    const criteria = withBoundaryCriterion(['x が通る'], parent, { boundaryRows: [1, 3] });
    expect(criteria.filter((c) => c.includes(BOUNDARY_TABLE_CRITERION))).toHaveLength(1);
    expect(withBoundaryCriterion(criteria, parent, {})).toEqual(criteria);
  });

  it('boundary table row 2: missing or unreadable spec copies all rows', () => {
    for (const spec of [undefined, [], 'x', [1.5, 'a', null], {}, [0]]) {
      const got = inheritBoundaryTable(7, parent, spec)!;
      for (const k of ['A行', 'B行', 'C行']) expect(got.section).toContain(k);
    }
  });

  it('boundary table row 3: no table leaves output unchanged', () => {
    expect(inheritBoundaryTable(7, '## 事実\nなし', [1])).toBeNull();
    expect(inheritBoundaryTable(7, '## 境界の表\n表はまだ無い', undefined)).toBeNull();
    expect(withBoundaryCriterion(['a'], '## 事実\nなし', {})).toEqual(['a']);
  });

  it('boundary table row 4: out-of-range numbers are dropped and recorded', () => {
    const got = inheritBoundaryTable(7, parent, [2, 9, -1, 0, 1.5])!;
    expect(got.section).toContain('B行');
    expect(got.section).not.toContain('A行');
    expect(got.dropped).toEqual([9, -1, 0, 1.5]);
  });

  it('boundary table row 5: unclaimed rows stay on the parent', () => {
    const before = parent;
    inheritBoundaryTable(7, parent, [1]);
    expect(parent).toBe(before);
    expect(inheritBoundaryTable(7, parent, [1])!.section).not.toContain('C行');
  });
});

describe('boundary table parser edges', () => {
  it('empty or null parent body is unchanged', () => {
    expect(inheritBoundaryTable(7, '', [1])).toBeNull();
    expect(inheritBoundaryTable(7, null, [1])).toBeNull();
    expect(inheritBoundaryTable(7, undefined, undefined)).toBeNull();
  });

  it('row numbers at the exact bounds', () => {
    const got = inheritBoundaryTable(7, parent, [1, 3, 0, 4])!;
    expect(got.section).toContain('A行');
    expect(got.section).toContain('C行');
    expect(got.dropped).toEqual([0, 4]);
  });

  it('duplicate and unordered row numbers are normalized', () => {
    const got = inheritBoundaryTable(7, parent, [3, 1, 3, 1])!;
    expect(got.section.match(/A行/g)).toHaveLength(1);
    expect(got.section.indexOf('A行')).toBeLessThan(got.section.indexOf('C行'));
  });

  it('every number invalid falls back to all rows', () => {
    const got = inheritBoundaryTable(7, parent, [9])!;
    expect(got.section).toContain('B行');
    expect(got.dropped).toEqual([9]);
  });

  it('fullwidth pipe and escaped pipe in cells', () => {
    const t = body('| 場合 | 結果 |', '| --- | --- |', '| a｜b | c \\| d |');
    const got = inheritBoundaryTable(7, t, undefined)!;
    expect(got.section).toContain('| a｜b | c \\| d |');
  });

  it('table inside a code fence is ignored', () => {
    const t = ['## 境界の表', '```', ...TABLE, '```'].join('\n');
    expect(inheritBoundaryTable(7, t, undefined)).toBeNull();
  });

  it('only the first table under the heading is used', () => {
    const t = body(...TABLE, '', '| 別 | 表 |', '| --- | --- |', '| Z行 | z |');
    const got = inheritBoundaryTable(7, t, undefined)!;
    expect(got.section).toContain('C行');
    expect(got.section).not.toContain('Z行');
  });

  it('crlf body parses identically', () => {
    const got = inheritBoundaryTable(7, parent.replace(/\n/g, '\r\n'), [2])!;
    expect(got.section).toContain('B行');
    expect(got.section).not.toContain('\r');
  });

  it('header only table has no rows and is ignored', () => {
    expect(inheritBoundaryTable(7, body(TABLE[0], TABLE[1]), undefined)).toBeNull();
  });

  it('unparseable table does not block the split', () => {
    expect(() => inheritBoundaryTable(7, 42 as unknown as string, [1])).not.toThrow();
    expect(inheritBoundaryTable(7, 42 as unknown as string, [1])).toBeNull();
  });

  it('a child description is read again: inherited rows pass to the next split', () => {
    const first = inheritBoundaryTable(7, parent, [1, 3])!;
    const child = `分割元: #7 / 2\n\n${first.section}\n\n## 元のタスク #7 の説明（参考）\n${parent}`;
    const again = inheritBoundaryTable(9, child, [2])!;
    expect(again.section).toContain('## 境界の表（元のタスク #9 から引き継ぎ）');
    expect(again.section).toContain('C行');
    expect(again.section).not.toContain('A行');
    expect(withBoundaryCriterion([], child, {})).toContain(BOUNDARY_TABLE_CRITERION);
  });

  it.each([
    ['one spec misses the table, the other names row 1', [[99], [1]]],
    ['zero and a valid row', [[0], [2]]],
    [
      'negative and out of range with valid rows',
      [
        [-1, 99],
        [1, 3],
      ],
    ],
  ])('merged purposes: %s means every row', (_name, sets) => {
    const got = inheritBoundaryTable(7, parent, sets)!;
    for (const k of ['A行', 'B行', 'C行']) expect(got.section).toContain(k);
  });

  it('merged purposes with valid specs unite their rows only', () => {
    const got = inheritBoundaryTable(7, parent, [[1], [3]])!;
    expect(got.section).toContain('A行');
    expect(got.section).toContain('C行');
    expect(got.section).not.toContain('B行');
  });

  it.each([
    ['four backticks hold a three-backtick line', ['````', '```', ...TABLE, '````']],
    ['backtick fence holds a tilde line', ['```', '~~~', ...TABLE, '```']],
    ['tilde fence holds a backtick line', ['~~~', '```', ...TABLE, '~~~']],
    ['unclosed fence swallows the table', ['```', ...TABLE]],
  ])('table inside a code fence is ignored: %s', (_name, lines) => {
    expect(inheritBoundaryTable(7, ['## 境界の表', ...lines].join('\n'), undefined)).toBeNull();
  });

  it('a table after a properly closed longer fence is read', () => {
    const t = ['## 境界の表', '````', '```', '````', ...TABLE].join('\n');
    expect(inheritBoundaryTable(7, t, [1])!.section).toContain('A行');
  });
});
