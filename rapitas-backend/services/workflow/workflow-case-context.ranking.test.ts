/**
 * workflow-case-context.ranking.test
 *
 * Ranking of solved cases by title similarity and planned-file overlap (task 2313).
 */
import { describe, expect, mock, test } from 'bun:test';

mock.module('../../config/database', () => ({
  prisma: {},
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));
mock.module('./workflow-file-utils', () => ({
  resolveWorkflowDir: async () => null,
  readWorkflowFile: async () => null,
}));

const { rankSolvedCases } = await import('./workflow-case-context');
const { bigramJaccard } = await import('../memory/theme-saturation');

// 10 bigrams; 'abcd' shares 3 of them (0.3), 'mnop' none.
const CURRENT = 'abcdefghijk';
const TITLE_30 = 'abcd';
const UNRELATED = 'mnop';
const files = (...names: string[]) => new Set(names.map((n) => `src/${n}.ts`));
const CURRENT_FILES = files('a', 'b', 'c', 'd');

describe('rankSolvedCases with planned files', () => {
  test('fixtures have the intended title similarity', () => {
    expect(bigramJaccard(CURRENT, TITLE_30)).toBe(0.3);
    expect(bigramJaccard(CURRENT, UNRELATED)).toBe(0);
  });

  test('scenario 1: title match is picked and reported as title', () => {
    const [top] = rankSolvedCases(CURRENT, [{ id: 1, title: TITLE_30 }]);
    expect(top).toMatchObject({ id: 1, similarity: 0.3, matchedBy: 'title' });
  });

  test('scenario 2: file overlap 0.4 is picked when no title matches', () => {
    const [top] = rankSolvedCases(
      CURRENT,
      [{ id: 2, title: UNRELATED, files: files('a', 'b', 'e') }],
      CURRENT_FILES,
    );
    expect(top).toMatchObject({ id: 2, similarity: 0.4, matchedBy: 'files' });
  });

  test('scenario 3: rejects file similarity 0.15', () => {
    const others = Array.from({ length: 16 }, (_, i) => `x${i}`);
    const ranked = rankSolvedCases(
      CURRENT,
      [{ id: 3, title: UNRELATED, files: files('a', 'b', 'c', ...others) }],
      CURRENT_FILES,
    );
    expect(ranked).toEqual([]);
  });

  test('scenario 4: file overlap 0.6 outranks title 0.3', () => {
    const [top] = rankSolvedCases(
      CURRENT,
      [
        { id: 4, title: TITLE_30 },
        { id: 5, title: UNRELATED, files: files('a', 'b', 'c', 'e') },
      ],
      CURRENT_FILES,
    );
    expect(top).toMatchObject({ id: 5, similarity: 0.6, matchedBy: 'files' });
  });

  test('scenario 6: title match without candidate files', () => {
    const [top] = rankSolvedCases(CURRENT, [{ id: 7, title: TITLE_30 }], CURRENT_FILES);
    expect(top).toMatchObject({ id: 7, similarity: 0.3, matchedBy: 'title' });
  });

  test('includes file similarity of exactly 0.2', () => {
    const [top] = rankSolvedCases(
      CURRENT,
      [{ id: 8, title: UNRELATED, files: files('a', 'e') }],
      CURRENT_FILES,
    );
    expect(top).toMatchObject({ id: 8, similarity: 0.2, matchedBy: 'files' });
  });

  test('includes title similarity of exactly 0.25', () => {
    const [top] = rankSolvedCases('abcde', [{ id: 9, title: 'ab' }]);
    expect(top).toMatchObject({ id: 9, similarity: 0.25, matchedBy: 'title' });
  });

  test('ties resolve to title', () => {
    const [top] = rankSolvedCases(
      'abcde',
      [{ id: 10, title: 'ab', files: files('a') }],
      CURRENT_FILES,
    );
    expect(top).toMatchObject({ similarity: 0.25, matchedBy: 'title' });
  });

  test('matchedBy ignores the unqualified side', () => {
    // title 2/9 (below 0.25) is larger than the qualifying file overlap 0.2.
    const [top] = rankSolvedCases(
      'abcdefghij',
      [{ id: 11, title: 'abc', files: files('a', 'e') }],
      CURRENT_FILES,
    );
    expect(top).toMatchObject({ similarity: 2 / 9, matchedBy: 'files' });
  });

  test('keeps input order on equal score', () => {
    const ranked = rankSolvedCases(CURRENT, [
      { id: 13, title: TITLE_30 },
      { id: 12, title: TITLE_30 },
    ]);
    expect(ranked.map((r) => r.id)).toEqual([13, 12]);
  });
});
