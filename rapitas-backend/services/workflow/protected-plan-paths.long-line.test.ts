/**
 * protected-plan-paths.long-line.test
 *
 * A very long line (a base64 payload inside a question.md) must not stall the scan: the
 * negation predicates are unanchored at the start and end-anchored, so on a 6 KB line of path
 * characters they backtracked for ~44 s and the event-loop watchdog restarted the backend in a
 * loop (2026-12-16, the screen-mock question of task 1938).
 */
import { describe, it, expect } from 'bun:test';
import { findProtectedPathMentions, findProtectedPlanPaths } from './protected-plan-paths';

const BLOB = 'PCFkb2N0eXBlIGh0bWw/PGh0bWwgbGFuZz0namEnPjxoZWFk'.repeat(140); // ~6.7 KB
const QUESTION = [
  '# 画面モックの選択',
  '```json:screen-mocks',
  `{"round":2,"mocks":[{"id":"mock-1","htmlBase64":"${BLOB}"},{"id":"mock-2","htmlBase64":"${BLOB}"}]}`,
  '```',
  '- `.github/workflows/ci.yml` は変更しない',
  '- `.husky/pre-commit` を変更する',
].join('\n');

describe('a long line in the scanned text', () => {
  it('is scanned in well under a second', () => {
    const started = performance.now();
    findProtectedPlanPaths(QUESTION);
    findProtectedPathMentions(QUESTION);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('still judges the short lines around it', () => {
    const paths = findProtectedPlanPaths(QUESTION);
    expect(paths).toContain('.husky/pre-commit');
    expect(paths).not.toContain('.github/workflows/ci.yml');
  });

  it('a protected path on a long line is still reported, never excluded', () => {
    const line = `${'あ'.repeat(2100)} .husky/pre-commit は変更しない`;
    expect(findProtectedPlanPaths(line)).toContain('.husky/pre-commit');
  });
});
