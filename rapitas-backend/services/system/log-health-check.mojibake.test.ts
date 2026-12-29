/**
 * log-health-check.mojibake.test
 *
 * groupEntries must title a concern with readable Japanese when the logged
 * message is UTF-8 that was decoded byte-by-byte (atob of a UTF-8 Base64 is
 * the case that filed 2300/2301 as "æ¤è¨¼ç¨…" on 2026-12-24).
 */
import { describe, it, expect } from 'bun:test';
import { groupEntries } from './log-health-check';

/** Encode as UTF-8 and read each byte back as one char, as atob() does. */
function asLatin1(text: string): string {
  return String.fromCharCode(...new TextEncoder().encode(text));
}

describe('groupEntries — UTF-8 read byte by byte', () => {
  const cases: Array<[string, string, string]> = [
    ['garbled Japanese', asLatin1('検証用の記録読み取り障害'), '検証用の記録読み取り障害'],
    ['garbled mixed text', asLatin1('task # の読み取りに失敗'), 'task # の読み取りに失敗'],
    ['plain Japanese', '記録の読み取りに失敗', '記録の読み取りに失敗'],
    ['plain ASCII', 'request failed', 'request failed'],
    // Real Latin-1 text that is not valid UTF-8 bytes stays as it was.
    ['genuine Latin-1', 'café déjà vu', 'café déjà vu'],
  ];
  for (const [name, msg, expected] of cases) {
    it(`${name} → ${expected}`, () => {
      const [group] = groupEntries([{ level: 50, name: 'error-handler', msg }]);
      expect(group.sampleMsg).toBe(expected);
      expect(group.normalizedMsg).toBe(expected);
    });
  }

  it('restores the sample stack too', () => {
    const stack = `Error: ${asLatin1('読み取り障害')}\n    at load (C:\\Projects\\rapitas\\rapitas-backend\\x.ts:1:1)`;
    const [group] = groupEntries([{ level: 50, name: 'error-handler', msg: 'x', stack }]);
    expect(group.sampleStack).toBe(
      'Error: 読み取り障害\n    at load (C:\\Projects\\rapitas\\rapitas-backend\\x.ts:1:1)',
    );
  });
});
