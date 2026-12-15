/**
 * self-check-question.test
 *
 * The hold table stays two columns wide when a blocker's detail carries
 * backslashes or pipes (task 1761, CodeQL js/incomplete-sanitization).
 */
import { describe, expect, test } from 'bun:test';
import { buildHoldQuestion } from './self-check-question';

// [name, input, expected cell] — a trailing backslash cannot be written with String.raw.
const CASES: Array<[string, string, string]> = [
  ['a backslash', String.raw`a\b`, String.raw`a\\b`],
  ['a trailing backslash', '末尾\\', '末尾\\\\'],
  ['a backslash before a pipe', String.raw`a\|b`, String.raw`a\\\|b`],
  ['a pipe', 'a|b', String.raw`a\|b`],
  ['plain text', 'abc', 'abc'],
];

describe('buildHoldQuestion table cells', () => {
  test.each(CASES)('escapes %s', (_name, detail, expected) => {
    const body = buildHoldQuestion({
      taskTitle: 'T',
      decision: { ready: false, blockers: [{ kind: 'missing_coverage', detail }], notes: [] },
      priorQuestions: 0,
    });
    expect(body.split('\n')).toContain(`| missing_coverage | ${expected} |`);
  });
});
