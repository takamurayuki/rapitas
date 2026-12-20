/**
 * merge-failure-classify.test
 *
 * Boundary rows 1-5 and 12 of task 1939: a failed merge is classified from a re-read of the
 * PR, never from the error text.
 */
import { describe, test, expect, mock } from 'bun:test';

mock.module('../../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { classifyMergeFailure } = await import('./merge-failure-classify');

const read = (headSha: string | null, mergeState: string | null) => async () => ({
  headSha,
  mergeState,
});

describe('classifyMergeFailure', () => {
  test('classify: head moved → head_moved', async () => {
    expect(await classifyMergeFailure('old', read('new', 'DIRTY'))).toBe('head_moved');
  });
  test('classify: same head + DIRTY → conflict', async () => {
    expect(await classifyMergeFailure('a', read('a', 'DIRTY'))).toBe('conflict');
  });
  test('classify: same head + BLOCKED → other', async () => {
    expect(await classifyMergeFailure('a', read('a', 'BLOCKED'))).toBe('other');
    expect(await classifyMergeFailure('a', read('a', 'CLEAN'))).toBe('other');
  });
  test('classify: unreadable head → indeterminate', async () => {
    expect(await classifyMergeFailure('a', async () => null)).toBe('indeterminate');
    expect(await classifyMergeFailure('a', read(null, 'DIRTY'))).toBe('indeterminate');
  });
  test('classify: UNKNOWN state → indeterminate', async () => {
    expect(await classifyMergeFailure('a', read('a', 'UNKNOWN'))).toBe('indeterminate');
    expect(await classifyMergeFailure('a', read('a', null))).toBe('indeterminate');
  });
  test('classify: read timeout → indeterminate', async () => {
    const boom = async () => {
      throw new Error('Command failed: gh pr view ... ETIMEDOUT');
    };
    expect(await classifyMergeFailure('a', boom)).toBe('indeterminate');
  });
  test('classify: a moved head wins even when the new state is DIRTY, and a changed head is never a conflict', async () => {
    expect(await classifyMergeFailure('a', read('b', 'DIRTY'))).not.toBe('conflict');
  });
});
