/**
 * screen-mock-validate.test
 *
 * The allow-list check of mock html (#1913): the byte limit, the characters a
 * model can hide a script behind, and the reader of the model's output.
 */
import { describe, it, expect } from 'bun:test';
import { MOCK_HTML_MAX_BYTES } from './screen-mock-question';
import { parseGeneratedMock, validateMockHtml } from './screen-mock-validate';

const page = (body: string, head = '') =>
  `<!doctype html><html><head><meta charset="utf-8"><style>.a{color:#111}${head}</style></head><body>${body}</body></html>`;

describe('validateMockHtml', () => {
  it('accepts a plain page with the listed elements', () => {
    const html = page(
      '<div class="a" data-x="1"><h1>題</h1><button type="button">保存</button><a>link</a><img alt="" src="data:image/png;base64,AAAA"></div>',
    );
    expect(validateMockHtml(html)).toEqual({ ok: true });
  });

  it('html at the byte limit passes and one byte over fails', () => {
    const shell = page('<p></p>');
    const fill = (n: number) => page(`<p>${'a'.repeat(n)}</p>`);
    const room = MOCK_HTML_MAX_BYTES - Buffer.byteLength(shell, 'utf-8');
    expect(validateMockHtml(fill(room)).ok).toBe(true);
    expect(validateMockHtml(fill(room + 1))).toEqual({ ok: false, reason: 'too_large' });
  });

  it('japanese text counts utf-8 bytes', () => {
    const shell = page('<p></p>');
    const room = MOCK_HTML_MAX_BYTES - Buffer.byteLength(shell, 'utf-8');
    // 3 bytes each: the character count under the limit would still be over in bytes.
    expect(validateMockHtml(page(`<p>${'あ'.repeat(Math.floor(room / 3))}</p>`)).ok).toBe(true);
    expect(validateMockHtml(page(`<p>${'あ'.repeat(Math.floor(room / 3) + 1)}</p>`)).ok).toBe(
      false,
    );
  });

  it('unsafe elements and css are rejected', () => {
    const bad = [
      '<script>alert(1)</script>',
      '<iframe src="x"></iframe>',
      '<form action="x"><input></form>',
      '<base href="//x">',
      '<link rel="stylesheet" href="x">',
      '<object data="x"></object>',
      '<embed src="x">',
      '<svg></svg>',
      '<meta http-equiv="refresh" content="0;url=x">',
      '<a href="https://x">x</a>',
      '<img src="https://x/a.png">',
      '<div onclick="x()">x</div>',
      '<div style="background:url(x)">x</div>',
      '<p>1 < 2</p>',
    ];
    for (const body of bad) expect(validateMockHtml(page(body)).ok).toBe(false);
    expect(validateMockHtml(page('<p>x</p>', '@import "x";')).ok).toBe(false);
    expect(validateMockHtml(page('<p>x</p>', '.a{background:URL(x)}')).ok).toBe(false);
    expect(validateMockHtml(page('<p>x</p>', '.a{width:expression(x)}')).ok).toBe(false);
    expect(validateMockHtml(page('<p>x</p>', '.a{color:\\72 ed}')).ok).toBe(false);
    // Functions that take a plain string URL, which url() checks do not see.
    for (const css of [
      'body{background-image:image-set("https://example.invalid/a.png" 1x)}',
      'body{background:-webkit-image-set("a.png" 1x)}',
      'body{background:image("a.png")}',
      'body{cursor:src("a.png")}',
      '@font-face{font-family:x;src:local(x)}',
      'body{content:"http://example.invalid"}',
    ]) {
      expect(validateMockHtml(page('<p>x</p>', css)).ok).toBe(false);
    }
    expect(
      validateMockHtml(page('<p style="background:image-set(\'https://x/a.png\' 1x)">x</p>')).ok,
    ).toBe(false);
  });

  it('mixed case and entities are rejected', () => {
    expect(validateMockHtml(page('<ScRiPt>alert(1)</ScRiPt>')).ok).toBe(false);
    expect(validateMockHtml(page('<div ONCLICK="x()">x</div>')).ok).toBe(false);
    expect(validateMockHtml(page('<div title="&#x6a;avascript:x">x</div>')).ok).toBe(false);
    // NOTE: &copy; is on the fixed entity list since task 1938; an unlisted one stays refused.
    expect(validateMockHtml(page('<p>&colon;</p>')).ok).toBe(false);
    expect(validateMockHtml(page('<p>&amp; &lt; &nbsp;</p>')).ok).toBe(true);
  });

  it('rejects empty input', () => {
    expect(validateMockHtml('   ').ok).toBe(false);
    expect(validateMockHtml('plain text').ok).toBe(false);
  });
});

describe('parseGeneratedMock', () => {
  const fence = (o: unknown) => `前置き\n\`\`\`json screen-mock\n${JSON.stringify(o)}\n\`\`\``;

  it('reads a valid mock', () => {
    const html = page('<p>ok</p>');
    expect(parseGeneratedMock(fence({ summary: ' 配置を変える ', html }))).toEqual({
      summary: '配置を変える',
      html,
    });
  });

  it('returns null for a missing fence, bad json, a long summary or unsafe html', () => {
    expect(parseGeneratedMock('no fence')).toBeNull();
    expect(parseGeneratedMock('```json screen-mock\n{oops\n```')).toBeNull();
    expect(
      parseGeneratedMock(fence({ summary: 'あ'.repeat(121), html: page('<p>x</p>') })),
    ).toBeNull();
    expect(parseGeneratedMock(fence({ summary: '', html: page('<p>x</p>') }))).toBeNull();
    expect(
      parseGeneratedMock(fence({ summary: 's', html: page('<script>x</script>') })),
    ).toBeNull();
  });
});
