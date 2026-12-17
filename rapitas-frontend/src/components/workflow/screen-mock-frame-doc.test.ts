/**
 * screen-mock-frame-doc.test
 *
 * Pins the document built for the large mock frame: the policy precedes the mock, the hash in
 * the policy is the hash of the script that ships, and only a well-formed height is read.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildMockFrameDoc,
  MOCK_FRAME_MAX_PX,
  MOCK_FRAME_SCRIPT,
  MOCK_FRAME_SCRIPT_SHA256,
  MOCK_QUERY_MESSAGE,
  readMockHeight,
} from './screen-mock-frame-doc';

describe('buildMockFrameDoc', () => {
  it('the policy hash is the hash of the script that ships', () => {
    const real = createHash('sha256').update(MOCK_FRAME_SCRIPT, 'utf8').digest('base64');
    expect(MOCK_FRAME_SCRIPT_SHA256).toBe(real);
  });

  it('puts the policy before the mock and the script after it', () => {
    const doc = buildMockFrameDoc('<!doctype html><html><body><p>案</p></body></html>');
    const policy = doc.indexOf('Content-Security-Policy');
    const mock = doc.indexOf('<p>案</p>');
    const script = doc.indexOf(`<script>${MOCK_FRAME_SCRIPT}</script>`);
    expect(doc.startsWith('<!doctype html><meta http-equiv=')).toBe(true);
    expect(policy).toBeGreaterThan(0);
    expect(policy).toBeLessThan(mock);
    expect(script).toBeGreaterThan(mock);
  });

  it('lets no request leave and names exactly one script', () => {
    const doc = buildMockFrameDoc('<p>x</p>');
    expect(doc).toContain("default-src 'none'");
    expect(doc).toContain(`script-src 'sha256-${MOCK_FRAME_SCRIPT_SHA256}'`);
    expect(doc).not.toContain("'unsafe-eval'");
    expect(doc).not.toMatch(/script-src[^;"]*'unsafe-inline'/);
  });
});

describe('the frame script', () => {
  it('is one script that cannot close itself early', () => {
    const doc = buildMockFrameDoc('<p>x</p>');
    expect(doc.match(/<script[\s>]/gi)).toHaveLength(1);
    expect(MOCK_FRAME_SCRIPT).not.toContain('</script');
    expect(() => new Function(MOCK_FRAME_SCRIPT)).not.toThrow();
  });

  it('answers only its parent, only to the agreed queries, and draws nothing', () => {
    expect(MOCK_QUERY_MESSAGE).toBe('rapitas-mock-query');
    expect(MOCK_FRAME_SCRIPT).toContain('e.source!==parent');
    expect(MOCK_FRAME_SCRIPT).toContain("d.kind==='point'");
    expect(MOCK_FRAME_SCRIPT).toContain("d.kind==='rect'");
    expect(MOCK_FRAME_SCRIPT).not.toMatch(
      /createElement|appendChild|innerHTML\s*=|fetch\(|XMLHttpRequest/,
    );
  });
});

describe('readMockHeight', () => {
  const msg = (height: unknown, type: unknown = 'rapitas-mock-height') => ({ type, height });

  it.each([
    ['a whole height', msg(812), 812],
    ['a fractional height, rounded up', msg(812.2), 813],
    ['a height over the cap', msg(MOCK_FRAME_MAX_PX + 5000), MOCK_FRAME_MAX_PX],
    ['zero', msg(0), null],
    ['a negative height', msg(-40), null],
    ['NaN', msg(Number.NaN), null],
    ['Infinity', msg(Number.POSITIVE_INFINITY), null],
    ['a height written as text', msg('812'), null],
    ['another message type', msg(812, 'something-else'), null],
    ['no type', { height: 812 }, null],
    ['a string', 'rapitas-mock-height', null],
    ['null', null, null],
  ])('%s', (_name, data, expected) => {
    expect(readMockHeight(data)).toBe(expected);
  });
});
