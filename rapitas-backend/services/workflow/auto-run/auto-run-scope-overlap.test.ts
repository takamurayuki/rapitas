/**
 * auto-run-scope-overlap.test
 *
 * Open-PR overlap judgement (hasScopeOverlap) and append-only gate lists: a PR that only
 * adds a line to ci-gate-tests.txt must not hold back a candidate that does the same.
 */
import { describe, expect, test } from 'bun:test';
import { hasScopeOverlap } from './auto-run-scope-overlap';

const LIST = 'rapitas-backend/scripts/ci-gate-tests.txt';

describe('hasScopeOverlap with append-only lists', () => {
  const cases: Array<[string, string[], string[], boolean]> = [
    ['only the list is shared', [LIST, 'services/a.ts'], [LIST, 'services/b.ts'], false],
    ['list named without its package folder', ['scripts/ci-gate-tests.txt'], [LIST], false],
    [
      'sqlite list on both sides',
      ['rapitas-backend/scripts/sqlite-compat-tests.txt'],
      ['rapitas-backend/scripts/sqlite-compat-tests.txt'],
      false,
    ],
    ['list plus another shared file', [LIST, 'services/a.ts'], [LIST, 'services/a.ts'], true],
    ['no list, same file', ['services/a.ts'], ['rapitas-backend/services/a.ts'], true],
    ['empty plan', [], [LIST], false],
    ['empty open PR files', [LIST], [], false],
  ];
  test.each(cases)('%s', (_name, plan, pr, expected) => {
    expect(hasScopeOverlap(plan, pr)).toBe(expected);
  });
});
