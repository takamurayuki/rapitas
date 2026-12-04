/**
 * wysiwyg-roundtrip.test
 *
 * Markdown opened in the visual editor and written back without an edit is
 * the same Markdown, for every construct the editor offers, so opening a
 * note never rewrites it.
 */
import { describe, it, expect } from 'vitest';
import { domToMarkdown } from '../html-to-markdown';
import { markdownToEditableHtml, roundTripChanges } from './markdown-to-editable-html';

function roundTrip(markdown: string): string {
  const root = document.createElement('div');
  root.innerHTML = markdownToEditableHtml(markdown);
  return domToMarkdown(root);
}

const CASES: Array<[string, string]> = [
  ['headings', '# 見出し1\n\n## 見出し2\n\n### 見出し3'],
  ['a paragraph with a line break', '一行目\n二行目'],
  ['bullets and numbers', '- 一\n- 二\n\n1. いち\n2. に'],
  ['a nested list', '- 親\n  - 子'],
  ['a checklist', '- [ ] 未完\n- [x] 完了'],
  ['a quote', '> 引用'],
  ['code with a language', '```ts\nconst a = 1;\n```'],
  ['a mermaid diagram', '```mermaid\ngraph TD\n  A-->B\n```'],
  ['a table', '| 列1 | 列2 |\n| --- | --- |\n| a | b |'],
  ['a link', '[参考](https://example.com)'],
  ['bold, italic and strike', '**太** *斜* ~~消~~'],
  ['text colour', '<span style="color:#E53935">赤字</span>'],
  ['highlight', '<mark style="background-color:#FFF59D">重要</mark>'],
  ['font size', '<span style="font-size:24px">大</span>'],
  ['underline', '<u>下線</u>'],
  ['bold inside a colour', '前<span style="color:#E53935">**太**</span>後'],
  [
    'nested allowed forms',
    '<span style="font-size:24px"><span style="color:#E53935">大赤</span></span>',
  ],
];

describe('the visual editor round trip', () => {
  for (const [name, markdown] of CASES) {
    it(`keeps ${name} unchanged`, () => {
      expect(roundTrip(markdown)).toBe(markdown);
      expect(roundTripChanges(markdown, markdownToEditableHtml(markdown))).toBe(false);
    });
  }

  it('gives the checklist boxes back to the user (not disabled)', () => {
    const html = markdownToEditableHtml('- [ ] 未完');
    expect(html).toContain('type="checkbox"');
    expect(html).not.toContain('disabled');
  });

  it('keeps disallowed HTML as text, never as an element', () => {
    const html = markdownToEditableHtml('前<script>alert(1)</script><span onclick="x">a</span>');
    const scratch = document.createElement('div');
    scratch.innerHTML = html;
    expect(scratch.querySelector('script')).toBeNull();
    expect(scratch.querySelector('[onclick]')).toBeNull();
    expect(html).not.toContain('<script');
  });

  it('reports a body the editor would write differently', () => {
    const markdown = '* 星の箇条書き';
    expect(roundTripChanges(markdown, markdownToEditableHtml(markdown))).toBe(true);
  });

  it('opens an empty body as an empty surface', () => {
    expect(markdownToEditableHtml('')).toBe('');
  });
});

// Task 1761: GFM drops surplus body cells, so a split cell is only visible in
// the contents of the second cell — counting cells is not enough.
describe('table cells with a backslash before a pipe', () => {
  function write(cell: string): string {
    const root = document.createElement('div');
    root.innerHTML = `<table><tr><th>A</th><th>B</th></tr><tr><td>${cell}</td><td>x</td></tr></table>`;
    return domToMarkdown(root);
  }

  function bodyCells(markdown: string): Array<string | null> {
    const root = document.createElement('div');
    root.innerHTML = markdownToEditableHtml(markdown);
    return Array.from(root.querySelectorAll('tbody td'), (td) => td.textContent);
  }

  it.each([
    ['code', String.raw`<code>a\|b</code>`],
    ['an href', String.raw`<a href="https://example.com/a\|b">t</a>`],
    ['an alt', String.raw`<img src="p.png" alt="a\|b">`],
  ])('keeps two columns for %s', (_name, cell) => {
    const cells = bodyCells(write(cell));
    expect(cells).toHaveLength(2);
    expect(cells[1]).toBe('x');
  });

  it('stays the same from the second write of a code cell on', () => {
    const first = write(String.raw`<code>a\|b</code>`);
    expect(bodyCells(first)).toEqual([String.raw`a\\|b`, 'x']);
    expect(roundTrip(first)).toBe(first);
  });

  it('leaves a table with a pipe typed as words unchanged', () => {
    const markdown = write('a|b');
    expect(bodyCells(markdown)).toEqual(['a|b', 'x']);
    expect(roundTrip(markdown)).toBe(markdown);
  });

  it('leaves code outside a table as it is', () => {
    const root = document.createElement('div');
    root.innerHTML = String.raw`<p><code>a\|b</code></p>`;
    expect(domToMarkdown(root)).toBe(String.raw`${'`'}a\|b${'`'}`);
  });
});
