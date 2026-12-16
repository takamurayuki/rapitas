/**
 * screen-mock-validate.plain-html.test
 *
 * The html a model writes without being told otherwise must pass the mock
 * allow-list. Before this, `<html lang="ja">` alone was refused, so no real
 * generation ever produced three valid mocks (task 1938, 2026-12-16).
 */
import { describe, it, expect } from 'bun:test';
import { buildMockPrompt } from './screen-mock-question';
import { explainGeneratedMock, parseGeneratedMock, validateMockHtml } from './screen-mock-validate';

const ok = { ok: true } as const;

describe('html a model writes by default', () => {
  it.each([
    [
      'lang and dir on html',
      '<!doctype html><html lang="ja" dir="ltr"><body><p>a</p></body></html>',
    ],
    [
      'viewport meta',
      '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body></body></html>',
    ],
    ['label for', '<div><label for="q">検索</label><input id="q" type="text" name="q"></div>'],
    ['tabindex and hidden', '<div tabindex="0" hidden>a</div>'],
    ['form field states', '<textarea rows="3" cols="20" readonly required></textarea>'],
    ['table scope', '<table><tr><th scope="col">a</th></tr></table>'],
    ['image size', '<img alt="" width="16" height="16" src="data:image/png;base64,AAAA">'],
    [
      'inert text elements',
      '<p><kbd>Esc</kbd> <code>a</code> <b>b</b> <i>i</i> <u>u</u> <mark>m</mark> <sub>1</sub><sup>2</sup> <abbr title="x">x</abbr> <time>9:00</time></p><pre>a</pre><blockquote>q</blockquote>',
    ],
    [
      'inert structure elements',
      '<figure><img alt=""><figcaption>c</figcaption></figure><dl><dt>a</dt><dd>b</dd></dl><details open><summary>s</summary>d</details><fieldset><legend>l</legend></fieldset><table><caption>c</caption></table><progress value="1" max="3"></progress>',
    ],
    ['a comment between tags', '<div><!-- 見出し --><p>a</p></div>'],
    [
      'common symbol entities',
      '<button>&times;</button><p>&copy; &hellip; &rarr; &mdash; &check;</p>',
    ],
  ])('accepts %s', (_name, html) => {
    expect(validateMockHtml(html)).toEqual(ok);
  });

  it('accepts a whole page of the usual shape', () => {
    const html =
      '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1"><title>案</title>' +
      '<style>/* 配色 */ .card{border:1px solid #ddd;border-radius:8px}</style></head>' +
      '<body><!-- 一覧 --><main><section class="card" tabindex="0"><h2>案 1</h2>' +
      '<button type="button" aria-label="閉じる">&times;</button></section></main></body></html>';
    expect(validateMockHtml(html)).toEqual(ok);
  });
});

describe('what stays refused', () => {
  it.each([
    ['a script element', '<div><script>alert(1)</script></div>'],
    ['an iframe', '<iframe title="x"></iframe>'],
    ['an event handler', '<button onclick="x()">a</button>'],
    ['a link target', '<a href="#">a</a>'],
    ['a refresh meta', '<meta http-equiv="refresh" content="0;url=x">'],
    ['a meta with another name', '<meta name="referrer" content="unsafe-url">'],
    ['a viewport meta carrying a url', '<meta name="viewport" content="https://example.com">'],
    ['an entity that can spell a paren', '<div style="background:url&lpar;x)">a</div>'],
    ['a numeric entity', '<p>&#x6a;</p>'],
    ['an unlisted entity in text', '<p>&colon;</p>'],
    ['an unclosed comment', '<div><!-- never closed <p>a</p></div>'],
    ['a comment that closes early', '<div><!--> <script>x</script> --></div>'],
    ['a conditional comment', '<!--[if IE]><p>a</p><![endif]-->'],
    ['a url in css', '<style>.a{background:url(x)}</style>'],
    ['a form action', '<form action="x"></form>'],
  ])('refuses %s', (_name, html) => {
    expect(validateMockHtml(html).ok).toBe(false);
  });
});

describe('explainGeneratedMock', () => {
  const fence = (o: unknown) => '```json screen-mock\n' + JSON.stringify(o) + '\n```';

  it('gives the reason html was refused, and agrees with parseGeneratedMock', () => {
    const text = fence({ summary: '案', html: '<iframe></iframe>' });
    expect(explainGeneratedMock(text)).toEqual({
      ok: false,
      reason: 'html: element iframe is not allowed',
    });
    expect(parseGeneratedMock(text)).toBeNull();
  });

  it.each([
    ['no fence', 'すみません、作れません', 'no_fence'],
    ['broken json', '```json screen-mock\n{"summary":\n```', 'bad_json'],
    ['missing html', fence({ summary: '案' }), 'bad_shape'],
    ['empty summary', fence({ summary: ' ', html: '<p>a</p>' }), 'bad_summary'],
  ])('names %s', (_name, text, reason) => {
    expect(explainGeneratedMock(text)).toEqual({ ok: false, reason });
  });

  it('returns the mock when it is valid', () => {
    const text = fence({
      summary: ' 大きく  開く ',
      html: '<html lang="ja"><body><p>a</p></body></html>',
    });
    expect(explainGeneratedMock(text)).toEqual({
      ok: true,
      mock: { summary: '大きく 開く', html: '<html lang="ja"><body><p>a</p></body></html>' },
    });
  });
});

describe('the prompt tells the model the rules the check applies', () => {
  const prompt = buildMockPrompt({
    title: 't',
    description: 'd',
    criteria: [],
    constraints: [],
    currentScreenSection: '',
    researchExcerpt: '',
    designDoc: '',
    variant: 1,
    previous: [],
    rejections: [],
  });

  it.each(['lang', 'aria-', 'href', 'iframe', 'svg', 'kbd', '&times;', 'コメント'])(
    'mentions %s',
    (word) => {
      expect(prompt).toContain(word);
    },
  );
});
