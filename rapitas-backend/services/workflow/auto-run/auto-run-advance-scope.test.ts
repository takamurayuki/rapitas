/**
 * auto-run-advance-scope.test
 *
 * CI-wait overlap filter: a list-only overlap passes, and a real overlap is refused
 * with the overlapping file names in the recorded detail (not a fixed sentence).
 */
import { describe, expect, test } from 'bun:test';
import { filterCiWaitOverlap, type CiWaitScope } from './auto-run-advance-scope';

const LIST = 'rapitas-backend/scripts/ci-gate-tests.txt';

function scope(ciWaitPrFiles: string[], planFiles: string[]): CiWaitScope {
  return {
    openPrFiles: ciWaitPrFiles,
    strict: true,
    ciWaitPrFiles,
    confirmedCiWaitPrs: new Set<number>(),
    ciWaitUnknown: false,
    getCiWaitPlanFiles: async () => planFiles,
    getPlanFiles: async () => planFiles,
  };
}

const candidate = { id: 1, status: 'todo' };

describe('filterCiWaitOverlap', () => {
  test('a list-only overlap passes', async () => {
    const f = filterCiWaitOverlap(scope([LIST, 'services/b.ts'], [LIST, 'services/a.ts']));
    expect(await f!(candidate)).toEqual({ ok: true });
  });

  test('a real overlap is refused and the detail names the file, not the list', async () => {
    const f = filterCiWaitOverlap(
      scope([LIST, 'rapitas-backend/services/a.ts'], [LIST, 'rapitas-backend/services/a.ts']),
    );
    const v = await f!(candidate);
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.reason).toBe('file_overlap');
      expect(v.detail.startsWith('CI 待ち PR と重複')).toBe(true);
      expect(v.detail).toContain('rapitas-backend/services/a.ts');
      expect(v.detail).not.toContain('ci-gate-tests.txt');
    }
  });

  test('the detail lists at most 20 files', async () => {
    const many = Array.from({ length: 25 }, (_, i) => `rapitas-backend/services/f${i}.ts`);
    const v = await filterCiWaitOverlap(scope(many, many))!(candidate);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.detail.split(', ').length).toBe(20);
  });

  test('no CI-wait files leaves the next filter untouched', () => {
    expect(filterCiWaitOverlap(scope([], [LIST]))).toBeUndefined();
  });
});
