/**
 * page-reply tests
 *
 * The notes and sources are written by code in a fixed shape, and the model's
 * text cannot make the viewer load anything from outside.
 */
import { describe, expect, test } from 'bun:test';
import { composePageReply, hasPageMarkers, sanitizeReply } from '../page-reply';
import type { PageResult } from '../page-fetcher';

const page = (partial: Partial<PageResult>): PageResult => ({
  url: 'https://example.com/a',
  finalUrl: 'https://example.com/a',
  status: 'ok',
  title: '題名',
  description: null,
  body: '本文',
  truncated: false,
  ...partial,
});
const compose = (
  pages: PageResult[],
  extra: Partial<Parameters<typeof composePageReply>[0]> = {},
) => composePageReply({ content: '回答', pages, supplements: [], omitted: 0, ...extra });

describe('sanitizeReply', () => {
  test('removes inline, reference-style and doubled image marks and <img>', () => {
    const out = sanitizeReply(
      '![a](https://evil/?d=1) ![b][r] !![c](https://evil/2) <IMG src=x> <image href=y>\n[r]: https://evil/3',
    );
    expect(out).not.toContain('![');
    expect(out).not.toMatch(/<im/i);
    expect(out).toContain('&lt;IMG');
  });

  test.each(['```mermaid', '~~~ Mermaid', '> ```mermaid', '- ```mer&#109;aid', '```mer\\maid'])(
    'turns the fence %s into text',
    (fence) => {
      const out = sanitizeReply(`${fence}\ngraph TD\n`);
      expect(out.split('\n')[0].endsWith('text')).toBe(true);
    },
  );

  test('leaves other code fences and ordinary links alone', () => {
    const input = '```ts\nconst a = 1;\n```\n[link](https://example.com)!';
    expect(sanitizeReply(input)).toBe(input);
  });
});

describe('composePageReply', () => {
  test('puts the sources under the answer, in order, with escaped title and URL', () => {
    const out = compose([
      page({ title: 'A [x](y) <b>\\\n', finalUrl: 'https://example.com/w_(1)' }),
      page({ title: null, finalUrl: 'https://second.example/p', truncated: true }),
    ]);
    expect(out.startsWith('回答\n\n---\n\n**読んだページ**')).toBe(true);
    expect(out).toContain('- [A x(y) b](https://example.com/w_%281%29)');
    expect(out).toContain(
      '- [second.example](https://second.example/p)(冒頭の部分だけを読みました)',
    );
    expect(out.indexOf('example.com/w_')).toBeLessThan(out.indexOf('second.example'));
  });

  test('states the reason above the answer and lists no source for a failure', () => {
    const out = compose([page({ status: 'blocked', body: '', reason: '内部アドレスです' })]);
    expect(
      out.startsWith('> 読めませんでした: https://example.com/a — 理由: 内部アドレスです'),
    ).toBe(true);
    expect(out).not.toContain('読んだページ');
  });

  test('says only the title was read, and that no supplement was found', () => {
    const partial = page({ status: 'partial', body: '' });
    const out = compose([partial], { unsupplementedUrl: partial.url });
    expect(out).toContain(
      '> 本文は読めませんでした: https://example.com/a — 読めたのは題名「題名」だけです。',
    );
    expect(out).toContain('> 紹介記事でも補えませんでした。');
    expect(out).not.toContain('**読んだページ**');
  });

  test('lists every element that was actually read', () => {
    const out = compose([page({ status: 'partial', description: 'd', body: '12345' })]);
    expect(out).toContain('読めたのは題名「題名」、説明文、本文の冒頭 5 字だけです。');
  });

  test('marks supplement articles and counts the unread URLs', () => {
    const original = page({ status: 'failed', body: '', reason: 'r' });
    const out = compose([original], {
      supplements: [page({ finalUrl: 'https://other.example/x', title: '紹介' })],
      supplementedUrl: original.url,
      omitted: 2,
    });
    expect(out).toContain(
      '> 元のページではなく紹介記事からのまとめです。元のページの本文は読めませんでした: https://example.com/a',
    );
    expect(out).toContain('**紹介記事の出典(元のページではなく紹介記事からのまとめ)**');
    expect(out).toContain('- [紹介](https://other.example/x)');
    expect(out).toContain('> 1回に読むのは3ページまでです。残り2件は読んでいません。');
  });

  test('closes a fence the model left open so the sources stay outside it', () => {
    const out = compose([page({})], { content: '```ts\nconst a = 1;' });
    expect(out).toContain('const a = 1;\n```\n\n---');
  });

  test('hasPageMarkers recognises its own replies only', () => {
    expect(hasPageMarkers([{ content: compose([page({})]) }])).toBe(true);
    expect(hasPageMarkers([{ content: compose([page({ status: 'failed', reason: 'r' })]) }])).toBe(
      true,
    );
    expect(hasPageMarkers([{ content: 'ふつうの返答' }])).toBe(false);
    expect(hasPageMarkers([])).toBe(false);
  });
});
