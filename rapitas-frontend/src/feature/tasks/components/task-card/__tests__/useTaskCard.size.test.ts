/**
 * useTaskCard.size.test
 *
 * Guards the 300-line product file limit for useTaskCard and its extracted types file.
 * Does not test hook behavior; that lives in useTaskCard.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MAX_LINES = 300; // product-file hard limit from CLAUDE.md section 3

/**
 * Counts physical lines the way `wc -l` / editors do: a terminating newline
 * does not start a new line, and CRLF counts the same as LF.
 */
function countLines(text: string): number {
  if (text === '') return 0;
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  // A trailing newline yields an empty last element that is not a line.
  return normalized.endsWith('\n') ? lines.length - 1 : lines.length;
}

function lineCount(file: string): number {
  return countLines(readFileSync(resolve(__dirname, '..', file), 'utf8'));
}

describe('countLines', () => {
  const cases: Array<[string, string, number]> = [
    ['empty file', '', 0],
    ['one line without trailing newline', 'a', 1],
    ['one line with LF', 'a\n', 1],
    ['300 LF-terminated lines', 'x\n'.repeat(300), 300],
    ['300 CRLF-terminated lines', 'x\r\n'.repeat(300), 300],
    ['300 lines, last unterminated', 'x\n'.repeat(299) + 'x', 300],
    ['301 LF-terminated lines', 'x\n'.repeat(301), 301],
  ];
  it.each(cases)('%s', (_name, text, expected) => {
    expect(countLines(text)).toBe(expected);
  });

  it('accepts exactly 300 lines and rejects 301', () => {
    expect(countLines('x\n'.repeat(300))).toBeLessThanOrEqual(MAX_LINES);
    expect(countLines('x\n'.repeat(301))).toBeGreaterThan(MAX_LINES);
  });
});

describe('useTaskCard file size', () => {
  it('useTaskCard.ts stays within the 300-line limit', () => {
    expect(lineCount('useTaskCard.ts')).toBeLessThanOrEqual(MAX_LINES);
  });

  it('useTaskCard.types.ts stays within the 300-line limit', () => {
    expect(lineCount('useTaskCard.types.ts')).toBeLessThanOrEqual(MAX_LINES);
  });
});
