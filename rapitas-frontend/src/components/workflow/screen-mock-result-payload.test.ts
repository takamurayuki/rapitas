/**
 * screen-mock-result-payload.test
 *
 * Reader of the `json:screen-result` block: absent, unterminated, malformed, stale-round and
 * the normal decode.
 */
import { describe, it, expect } from 'vitest';
import { parseScreenResult } from './screen-mock-result-payload';

const b64 = (s: string) => Buffer.from(s, 'utf-8').toString('base64');

function body(over: Record<string, unknown> = {}, round = 2, optionsRound = round): string {
  const view = {
    round,
    htmlBase64: b64('<p>案あ</p>'),
    imageUrl: `/workflow/tasks/9/screen-result/result?round=${round}`,
    darkImageUrl: null,
    ...over,
  };
  const options = {
    kind: 'execution_continuation',
    questions: [
      {
        id: `screen-result-r${optionsRound}`,
        summary: 's',
        options: [{ key: 'ok', label: 'ok', consequence: 'c' }],
        freeTextRequired: false,
      },
    ],
  };
  return `# 確認\n\n本文です\n\n\`\`\`json:options\n${JSON.stringify(options)}\n\`\`\`\n\n\`\`\`json:screen-result\n${JSON.stringify(view)}\n\`\`\`\n`;
}

describe('parseScreenResult', () => {
  it('parseScreenResult returns none when block is absent', () => {
    expect(parseScreenResult('# 質問\n\n本文')).toBeNull();
  });

  it('decodes the view and strips both blocks from the prose', () => {
    const dark = '/workflow/tasks/9/screen-result/result-dark?round=2';
    const r = parseScreenResult(body({ darkImageUrl: dark }));
    expect(r?.ok).toBe(true);
    if (!r?.ok) return;
    expect(r.view).toEqual({
      round: 2,
      questionId: 'screen-result-r2',
      html: '<p>案あ</p>',
      imageUrl: '/workflow/tasks/9/screen-result/result?round=2',
      darkImageUrl: dark,
    });
    expect(r.rest).toBe('# 確認\n\n本文です');
  });

  it('keeps darkImageUrl null when absent', () => {
    const r = parseScreenResult(body());
    expect(r?.ok && r.view.darkImageUrl).toBeNull();
  });

  it('parseScreenResult fails on unterminated block', () => {
    const md = body().replace(/```\n$/, '');
    const r = parseScreenResult(md);
    expect(r).toMatchObject({ ok: false, reason: 'invalid_json' });
    expect(r?.rest).not.toContain(b64('<p>案あ</p>'));
  });

  it('parseScreenResult fails on malformed json and base64', () => {
    expect(parseScreenResult('```json:screen-result\n{oops\n```\n')).toMatchObject({
      ok: false,
      reason: 'invalid_json',
    });
    expect(parseScreenResult(body({ htmlBase64: '***' }))).toMatchObject({
      ok: false,
      reason: 'decode',
    });
    expect(parseScreenResult(body({ htmlBase64: b64('   ') }))).toMatchObject({
      ok: false,
      reason: 'decode',
    });
  });

  it('rejects image urls outside the result window', () => {
    for (const imageUrl of ['https://evil.test/a.png', '/workflow/tasks/9/screen-result/../x']) {
      expect(parseScreenResult(body({ imageUrl }))).toMatchObject({
        ok: false,
        reason: 'invalid_json',
      });
    }
    expect(parseScreenResult(body({ darkImageUrl: 'http://x/y' }))).toMatchObject({ ok: false });
  });

  it('parseScreenResult rejects round mismatch', () => {
    expect(parseScreenResult(body({}, 2, 1))).toMatchObject({
      ok: false,
      reason: 'round_mismatch',
    });
  });
});

// A task with no chosen mock (#2056): the backend sends a null mock, with or without an image.
describe('parseScreenResult without a mock', () => {
  const url = '/workflow/tasks/9/screen-result/result?round=2';

  it('reads a result check with neither a mock nor an image', () => {
    const r = parseScreenResult(body({ htmlBase64: null, imageUrl: null }));
    expect(r?.ok && r.view).toMatchObject({ html: null, imageUrl: null, darkImageUrl: null });
  });

  it('reads a result check without a mock that has an image', () => {
    const r = parseScreenResult(body({ htmlBase64: null }));
    expect(r?.ok && r.view).toMatchObject({ html: null, imageUrl: url });
  });

  it('keeps the mock checks as they were', () => {
    // A chosen mock always has an image path; a missing mock key is not the same as null.
    expect(parseScreenResult(body({ imageUrl: null }))).toMatchObject({
      ok: false,
      reason: 'invalid_json',
    });
    expect(parseScreenResult(body({ htmlBase64: undefined }))).toMatchObject({
      ok: false,
      reason: 'decode',
    });
    expect(
      parseScreenResult(body({ htmlBase64: null, imageUrl: 'https://evil.test/a.png' })),
    ).toMatchObject({ ok: false, reason: 'invalid_json' });
  });
});
