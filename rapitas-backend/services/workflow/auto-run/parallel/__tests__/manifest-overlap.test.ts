/**
 * manifest-overlap.test
 *
 * Append-only gate lists (ci-gate-tests.txt and friends) must not count as a file
 * overlap: two tasks that each add one line to them can run side by side. Any other
 * shared file still refuses. Covers the parallel pair rule (judgePair / overlappingEntries).
 */
import { describe, expect, test } from 'bun:test';
import { overlappingFiles } from '../../auto-run-scope-overlap';
import { isAppendOnlyManifest } from '../conflict-prone-files';
import { judgePair, overlappingEntries, type PlanFileSet } from '../parallel-safety-rules';

const plan = (files: string[]) =>
  `\`\`\`json:plan-declaration\n${JSON.stringify({ version: 1, files, commands: [], externalHosts: [] })}\n\`\`\``;

// NOTE: rapitas-backend/scripts has 94 entries (>= 30), so production treats it as a broad folder.
const ctx = {
  requirePlans: true,
  tableLinked: false,
  incompleteTaskIds: new Set<number>(),
  isBroadDirectory: (dir: string) => dir === 'scripts' || dir === 'rapitas-backend/scripts',
};
const side = (taskId: number, files: string[]) => ({
  taskId,
  plan: plan(files),
  description: null,
});

const MANIFESTS = [
  'rapitas-backend/scripts/ci-gate-tests.txt',
  'rapitas-backend/scripts/sqlite-compat-tests.txt',
  'rapitas-backend/scripts/route-regression-tests.txt',
  'scripts/ci-gate-tests.txt',
  'ci-gate-tests.txt',
  'rapitas-backend\\scripts\\ci-gate-tests.txt',
];

describe('isAppendOnlyManifest', () => {
  test.each(MANIFESTS)('%s is an append-only list', (p) => {
    expect(isAppendOnlyManifest(p)).toBe(true);
  });

  test.each([
    'rapitas-backend/scripts/ci-gate-tests.txt.bak',
    'rapitas-backend/scripts/my-ci-gate-tests.txt',
    'rapitas-backend/scripts/ci-gate-triggers.json',
    'rapitas-backend/services/a.ts',
    'docs/ci-gate-tests.txt',
    'fixtures/sqlite-compat-tests.txt',
    'rapitas-frontend/scripts/route-regression-tests.txt',
    'rapitas-backend/services/ci-gate-tests.txt',
    'archive/scripts/sqlite-compat-tests.txt',
    'other/rapitas-backend/scripts/ci-gate-tests.txt',
    '',
  ])('%s is not', (p) => {
    expect(isAppendOnlyManifest(p)).toBe(false);
  });
});

describe('overlap judged on lists only', () => {
  test.each(MANIFESTS)('overlappingFiles ignores %s', (p) => {
    expect(overlappingFiles([p], ['rapitas-backend/scripts/ci-gate-tests.txt'])).toEqual([]);
  });

  test('list plus another shared file keeps only the other file', () => {
    expect(
      overlappingFiles(
        ['rapitas-backend/scripts/ci-gate-tests.txt', 'rapitas-backend/services/a.ts'],
        ['rapitas-backend/scripts/ci-gate-tests.txt', 'rapitas-backend/services/a.ts'],
      ),
    ).toEqual(['rapitas-backend/services/a.ts']);
  });

  test('two different lists do not meet each other either', () => {
    expect(
      overlappingFiles(
        ['rapitas-backend/scripts/sqlite-compat-tests.txt'],
        ['rapitas-backend/scripts/ci-gate-tests.txt'],
      ),
    ).toEqual([]);
  });

  test('empty inputs stay empty', () => {
    expect(overlappingFiles([], [])).toEqual([]);
  });
});

describe('same-named files elsewhere still overlap', () => {
  test.each([
    'docs/ci-gate-tests.txt',
    'fixtures/sqlite-compat-tests.txt',
    'rapitas-frontend/scripts/route-regression-tests.txt',
    'rapitas-backend/services/ci-gate-tests.txt',
    'archive/scripts/sqlite-compat-tests.txt',
  ])('overlappingFiles keeps %s', (p) => {
    expect(overlappingFiles([p], [p])).toEqual([p]);
  });

  test('judgePair refuses a pair sharing docs/ci-gate-tests.txt', () => {
    const v = judgePair(
      side(1, ['rapitas-backend/services/x/a.ts', 'docs/ci-gate-tests.txt']),
      side(2, ['rapitas-backend/routes/y/b.ts', 'docs/ci-gate-tests.txt']),
      ctx,
    );
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('file_overlap');
  });
});

describe('judgePair with a list', () => {
  const x = 'rapitas-backend/scripts/ci-gate-tests.txt';

  test('only the list is shared -> ok', () => {
    const v = judgePair(
      side(1, ['rapitas-backend/services/x/a.ts', x]),
      side(2, ['rapitas-backend/routes/y/b.ts', x]),
      ctx,
    );
    expect(v).toEqual({ ok: true });
  });

  test.each(MANIFESTS)('a pair sharing only %s is ok', (m) => {
    const v = judgePair(
      side(1, ['rapitas-backend/services/x/a.ts', m]),
      side(2, ['rapitas-backend/routes/y/b.ts', m]),
      ctx,
    );
    expect(v).toEqual({ ok: true });
  });

  test('two different lists on the two sides are ok', () => {
    const v = judgePair(
      side(1, ['rapitas-backend/services/x/a.ts', 'rapitas-backend/scripts/ci-gate-tests.txt']),
      side(2, ['rapitas-backend/routes/y/b.ts', 'rapitas-backend/scripts/sqlite-compat-tests.txt']),
      ctx,
    );
    expect(v).toEqual({ ok: true });
  });

  test('the list is shared and so is another file -> file_overlap naming that file only', () => {
    const v = judgePair(
      side(1, ['rapitas-backend/services/x/a.ts', x]),
      side(2, ['rapitas-backend/services/x/a.ts', x]),
      ctx,
    );
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.reason).toBe('file_overlap');
      expect(v.detail).toContain('rapitas-backend/services/x/a.ts');
      expect(v.detail).not.toContain('ci-gate-tests.txt');
    }
  });
});

describe('pattern entries', () => {
  const list = 'rapitas-backend/scripts/ci-gate-tests.txt';
  // NOTE: collectPlanFiles drops patterns this shallow, so the sets are built by hand to reach the loop.
  const set = (files: string[], patterns: string[]): PlanFileSet => ({
    files,
    patterns,
    ignoredPatterns: [],
  });

  test('a pattern covering the list does not overlap the list', () => {
    const a = set([], ['rapitas-backend/scripts/*.txt']);
    const b = set([list], []);
    expect(overlappingEntries(a, b)).toEqual([]);
    expect(overlappingEntries(b, a)).toEqual([]);
  });

  test('a pattern covering another shared file still overlaps', () => {
    const a = set([], ['rapitas-backend/scripts/*.ts']);
    const b = set([list, 'rapitas-backend/scripts/ci-gates.ts'], []);
    expect(overlappingEntries(a, b)).toEqual(['rapitas-backend/scripts/ci-gates.ts']);
  });
});
