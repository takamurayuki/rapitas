/**
 * log-health-filing-threshold.test
 *
 * A warn/error line seen once or twice in a day is not filed as a concern; a
 * fatal line always is (2026-12-05 cleanup of raw log-line concerns).
 */
import { describe, test, expect } from 'bun:test';
import { selectGroupsToFile, MIN_OCCURRENCES_TO_FILE } from './log-health-filing-threshold';

const g = (signature: string, level: number, count: number) => ({ signature, level, count });

describe('selectGroupsToFile', () => {
  test.each([
    { name: 'warn seen once', group: g('a', 40, 1), filed: false },
    { name: 'error seen twice', group: g('b', 50, 2), filed: false },
    {
      name: 'error seen at the threshold',
      group: g('c', 50, MIN_OCCURRENCES_TO_FILE),
      filed: true,
    },
    { name: 'warn seen often', group: g('d', 40, 12), filed: true },
    { name: 'fatal seen once', group: g('e', 60, 1), filed: true },
  ])('$name → filed=$filed', ({ group, filed }) => {
    expect(selectGroupsToFile([group], 20).map((x) => x.signature)).toEqual(
      filed ? [group.signature] : [],
    );
  });

  test('orders by level then count and keeps at most max', () => {
    const picked = selectGroupsToFile(
      [g('warn-many', 40, 50), g('err-few', 50, 3), g('err-many', 50, 9), g('fatal', 60, 1)],
      3,
    );
    expect(picked.map((x) => x.signature)).toEqual(['fatal', 'err-many', 'err-few']);
  });
});
