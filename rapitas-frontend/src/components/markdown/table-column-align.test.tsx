/**
 * table-column-align tests — a column is centred only when most of its body
 * cells are icon-only, and then every cell of it (header included) is centred;
 * otherwise icon cells follow the left-aligned majority (2026-11-29).
 */
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { MarkdownView } from './MarkdownView';
import { centredColumns } from './table-column-align';

describe('centredColumns', () => {
  it('centres a column whose body cells are mostly icons', () => {
    expect(
      centredColumns([
        ['a', '✅'],
        ['b', '✅'],
        ['c', '-'],
      ]),
    ).toEqual(new Set([1]));
  });

  it('leaves a column left-aligned when icons are the minority or tie', () => {
    expect(
      centredColumns([
        ['✅', 'x'],
        ['text', 'y'],
        ['more', 'z'],
      ]),
    ).toEqual(new Set());
    expect(centredColumns([['✅'], ['text']])).toEqual(new Set());
  });
});

describe('table column alignment in MarkdownView', () => {
  const md = [
    '| 項目 | 結果 | 補足 |',
    '| --- | --- | --- |',
    '| lint | ✅ | 問題なし |',
    '| test | ✅ | ✅ |',
    '| type | ❌ | 型の誤り |',
  ].join('\n');

  const column = (container: HTMLElement, index: number) =>
    Array.from(container.querySelectorAll('tr')).map((tr) => tr.children[index] as HTMLElement);

  it('centres the icon-majority column, header included', () => {
    const { container } = render(<MarkdownView content={md} />);
    for (const cell of column(container, 1)) expect(cell.className).toContain('text-center');
  });

  it('keeps a lone icon left-aligned in a text-majority column', () => {
    const { container } = render(<MarkdownView content={md} />);
    for (const cell of column(container, 2)) expect(cell.className).not.toContain('text-center');
  });
});
