/**
 * screen-mock-payload.test
 *
 * Pure tests for reading the `json:screen-mocks` block of a screen-mock question.
 */
import { describe, it, expect } from 'vitest';
import {
  hasScreenMocksBlock,
  parseScreenMocks,
  stripScreenMocksBlock,
} from './screen-mock-payload';

const b64 = (s: string) => Buffer.from(s, 'utf-8').toString('base64');

function body(opts: { round?: number; mocks?: unknown[]; raw?: string; qid?: string }): string {
  const round = opts.round ?? 1;
  const mocks =
    opts.mocks ??
    [1, 2, 3].map((n) => ({
      id: `mock-${n}`,
      summary: `案${n}`,
      htmlBase64: b64(`<p>日本語 ${n}</p>`),
    }));
  const payload = opts.raw ?? JSON.stringify({ round, mocks });
  const options = JSON.stringify({
    questions: [
      {
        id: opts.qid ?? `screen-mock-r${round}`,
        summary: 's',
        options: [{ key: 'A', label: 'a', consequence: 'c' }],
      },
    ],
  });
  return `# t\n\n本文\n\n\`\`\`json:screen-mocks\n${payload}\n\`\`\`\n\n\`\`\`json:options\n${options}\n\`\`\`\n`;
}

describe('screen-mock-payload', () => {
  it('detects the block', () => {
    expect(hasScreenMocksBlock(body({}))).toBe(true);
    expect(hasScreenMocksBlock('# 普通の質問\n')).toBe(false);
  });

  it('decodes utf-8 japanese html', () => {
    const r = parseScreenMocks(body({ round: 2 }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.payload.round).toBe(2);
      expect(r.payload.questionId).toBe('screen-mock-r2');
      expect(r.payload.mocks[0].html).toBe('<p>日本語 1</p>');
    }
  });

  it('reports missing when there is no block', () => {
    expect(parseScreenMocks('x')).toEqual({ ok: false, reason: 'missing' });
  });

  it('blocks on invalid json payload', () => {
    expect(parseScreenMocks(body({ raw: '{nope' }))).toEqual({ ok: false, reason: 'invalid_json' });
  });

  it.each([0, 2, 4])('blocks selection when mock count is %i', (n) => {
    const mocks = Array.from({ length: n }, (_, i) => ({
      id: `mock-${i + 1}`,
      summary: 's',
      htmlBase64: b64('<p>x</p>'),
    }));
    expect(parseScreenMocks(body({ mocks }))).toEqual({ ok: false, reason: 'count' });
  });

  it('blocks duplicate mock ids', () => {
    const mocks = ['mock-1', 'mock-2', 'mock-2'].map((id) => ({
      id,
      summary: 's',
      htmlBase64: b64('<p>x</p>'),
    }));
    expect(parseScreenMocks(body({ mocks }))).toEqual({ ok: false, reason: 'invalid_json' });
  });

  it('blocks ids that are not mock-N', () => {
    const mocks = ['a', 'b', 'c'].map((id) => ({ id, summary: 's', htmlBase64: b64('<p>x</p>') }));
    expect(parseScreenMocks(body({ mocks }))).toEqual({ ok: false, reason: 'invalid_json' });
  });

  it.each([0, -1, 1.5])('blocks round %s', (round) => {
    expect(parseScreenMocks(body({ round }))).toEqual({ ok: false, reason: 'invalid_json' });
  });

  it('blocks when html cannot be decoded', () => {
    const mocks = [1, 2, 3].map((n) => ({
      id: `mock-${n}`,
      summary: 's',
      htmlBase64: n === 2 ? '%%%' : b64('<p>x</p>'),
    }));
    expect(parseScreenMocks(body({ mocks }))).toEqual({ ok: false, reason: 'decode' });
  });

  // Boundary of the "nothing left" rule: comments, script and style do not count as content.
  it.each([
    ['comment only', '<!-- 生成失敗 -->'],
    ['script only', '<script>document.write("x")</script>'],
    ['style only', '<style>p{color:red}</style>'],
    ['empty html/body', '<html><body></body></html>'],
    [
      'doctype + head only',
      '<!doctype html><html><head><title>t</title></head><body></body></html>',
    ],
    ['nbsp only', '&nbsp;'],
    ['unclosed comment', '<!-- 生成途中'],
    ['unclosed script', "<script>document.write('案')"],
    ['unclosed style', '<style>body { background: red; }'],
    ['doctype + unclosed comment', '<!doctype html><html><body><!-- 生成途中'],
  ])('blocks html that has no element or text left: %s', (_n, html) => {
    const mocks = [1, 2, 3].map((n) => ({
      id: `mock-${n}`,
      summary: 's',
      htmlBase64: b64(n === 2 ? html : '<p>x</p>'),
    }));
    expect(parseScreenMocks(body({ mocks }))).toEqual({ ok: false, reason: 'empty_html' });
  });

  // Content that must NOT be treated as empty (the other direction of the same table).
  it.each([
    ['custom element script-demo', '<script-demo>案</script-demo>'],
    ['custom element style-guide', '<style-guide>案</style-guide>'],
    ['short comment close <!-->', '<!--><p>案</p>'],
    ['comment closed by --!>', '<!-- x --!><p>案</p>'],
    ['text after closed comment', '<!-- a -->案'],
    ['element after script', '<script>1</script><div></div>'],
  ])('accepts html that still has content: %s', (_n, html) => {
    const mocks = [1, 2, 3].map((n) => ({
      id: `mock-${n}`,
      summary: 's',
      htmlBase64: b64(n === 2 ? html : '<p>x</p>'),
    }));
    expect(parseScreenMocks(body({ mocks })).ok).toBe(true);
  });

  // Visibility (display:none, opacity, hidden ...) is out of scope: such html is accepted.
  it.each([
    '<div></div>',
    '<p>文字</p>',
    '<div style="height:100px;background:red"></div>',
    '<p style="display:none">x</p>',
  ])('accepts html that still has an element or text: %s', (html) => {
    const mocks = [1, 2, 3].map((n) => ({ id: `mock-${n}`, summary: 's', htmlBase64: b64(html) }));
    expect(parseScreenMocks(body({ mocks })).ok).toBe(true);
  });

  it('blocks when html is empty', () => {
    const mocks = [1, 2, 3].map((n) => ({
      id: `mock-${n}`,
      summary: 's',
      htmlBase64: n === 3 ? b64('  ') : b64('<p>x</p>'),
    }));
    expect(parseScreenMocks(body({ mocks }))).toEqual({ ok: false, reason: 'empty_html' });
  });

  it('blocks when round and question id disagree', () => {
    expect(parseScreenMocks(body({ round: 2, qid: 'screen-mock-r1' }))).toEqual({
      ok: false,
      reason: 'round_mismatch',
    });
  });

  describe('unclosed screen-mocks fence (truncated question.md)', () => {
    const full = body({});
    const start = full.indexOf('```json:screen-mocks');
    const closeAt = full.indexOf('```', start + 5 + 'json:screen-mocks'.length);
    const cases: Record<string, string> = {
      'cut right after the opening fence': full.slice(0, start) + '```json:screen-mocks\n',
      'cut in the middle of the json': full.slice(0, start + 60),
      'complete json but the closing fence is missing': full.slice(0, closeAt),
    };
    it.each(Object.entries(cases))('%s is detected and reported unreadable', (_n, md) => {
      expect(hasScreenMocksBlock(md)).toBe(true);
      expect(parseScreenMocks(md)).toEqual({ ok: false, reason: 'invalid_json' });
    });
    it.each(Object.entries(cases))('%s never leaves base64 in the stripped body', (_n, md) => {
      const out = stripScreenMocksBlock(md);
      expect(out).not.toContain('json:screen-mocks');
      expect(out).not.toContain('htmlBase64');
      expect(out).not.toContain(b64('<p>日本語 1</p>'));
    });
  });

  it('strips the screen-mocks block from the body', () => {
    const out = stripScreenMocksBlock(body({}));
    expect(out).not.toContain('json:screen-mocks');
    expect(out).not.toContain('htmlBase64');
    expect(out).toContain('json:options');
    expect(out).toContain('本文');
  });
});

describe('the check of one re-drawn mock', () => {
  const one = [{ id: 'mock-1', summary: '作り直し', htmlBase64: b64('<p>一枚</p>') }];
  const target = {
    rect: { x: 1, y: 2, w: 3, h: 4 },
    doc: { w: 10, h: 20 },
    partial: false,
    more: 0,
    elements: [{ path: [0], tag: 'div', text: 't', outer: '<div>' }],
  };
  const withComments = (comments: unknown, mocks: unknown[] = one) =>
    body({ mocks }) +
    `\n\`\`\`json:screen-mock-comments\n${JSON.stringify({ comments })}\n\`\`\`\n`;

  it('reads one mock together with the earlier comments', () => {
    const r = parseScreenMocks(
      withComments([
        { text: 'a', target },
        { text: 'b', target: null },
      ]),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.payload.single).toBe(true);
      expect(r.payload.mocks).toHaveLength(1);
      expect(r.payload.priorComments.map((c) => c.text)).toEqual(['a', 'b']);
    }
  });

  it('reads an empty history', () => {
    const r = parseScreenMocks(withComments([]));
    expect(r.ok && r.payload.single && r.payload.priorComments).toEqual([]);
  });

  it('does not take one mock without the comments block', () => {
    expect(parseScreenMocks(body({ mocks: one }))).toEqual({ ok: false, reason: 'count' });
  });

  it.each([
    ['a comment text that is not a string', [{ text: 1, target: null }]],
    ['a place outside the agreed shape', [{ text: 'a', target: { ...target, elements: [] } }]],
    ['a missing target', [{ text: 'a' }]],
    ['a non-array history', 'x'],
  ])('refuses %s', (_name, comments) => {
    expect(parseScreenMocks(withComments(comments))).toEqual({ ok: false, reason: 'count' });
  });

  it('keeps three mocks three even when a comments block is present', () => {
    const three = [1, 2, 3].map((n) => ({
      id: `mock-${n}`,
      summary: 's',
      htmlBase64: b64(`<p>${n}</p>`),
    }));
    const r = parseScreenMocks(withComments([{ text: 'a', target: null }], three));
    expect(r.ok && r.payload.single).toBe(false);
  });

  it('strips the comments block from the body, closed or not', () => {
    const closed = stripScreenMocksBlock(withComments([{ text: 'SECRET-COMMENT', target: null }]));
    expect(closed).not.toContain('SECRET-COMMENT');
    expect(closed).not.toContain('screen-mock-comments');
    const open = stripScreenMocksBlock(
      body({ mocks: one }) + '\n```json:screen-mock-comments\n{"comm',
    );
    expect(open).not.toContain('screen-mock-comments');
    expect(open).toContain('json:options');
  });
});
