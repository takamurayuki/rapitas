/**
 * test-triage-report.test
 *
 * Unit tests for buildTriagedTestCheck — the mapping from a triage outcome
 * (classification or null/indeterminate) to the `test` VerificationCheck.
 * Pins task 659: a null triage must open the gate (ok:true) and surface the
 * unattributed files, never masquerade as "all failures are new".
 */
import { describe, test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { triageTestFailures } from './test-triage';
import { buildTriagedTestCheck } from './test-triage-report';

const base = {
  scopedFiles: ['a.test.ts', 'b.test.ts'],
  rawFailures: ['bun test --isolate a.test.ts failed:\n1 fail'],
  commandCount: 1,
  maxDetailChars: 2000,
};

describe('buildTriagedTestCheck', () => {
  test('null triage (indeterminate) opens the gate and flags the scoped files', () => {
    const check = buildTriagedTestCheck({ ...base, triage: null });
    expect(check.name).toBe('test');
    expect(check.ran).toBe(true);
    expect(check.ok).toBe(true);
    expect(check.errorCount).toBe(0);
    expect(check.indeterminate).toBe(true);
    expect(check.indeterminateFailures).toEqual(['a.test.ts', 'b.test.ts']);
    expect(check.preExistingFailures).toBeUndefined();
    expect(check.details).toContain('indeterminate');
    expect(check.details).toContain('a.test.ts, b.test.ts');
    // The raw evidence is preserved so the report still shows what actually ran red.
    expect(check.details).toContain('1 fail');
  });

  test('null triage respects maxDetailChars', () => {
    const check = buildTriagedTestCheck({ ...base, triage: null, maxDetailChars: 40 });
    expect(check.details.length).toBeLessThanOrEqual(40);
  });

  test('classified triage with new failures fails with only the new count', () => {
    const check = buildTriagedTestCheck({
      ...base,
      triage: { preExisting: ['b.test.ts'], newFailures: ['a.test.ts'] },
    });
    expect(check.ok).toBe(false);
    expect(check.errorCount).toBe(1);
    expect(check.preExistingFailures).toEqual(['b.test.ts']);
    expect(check.indeterminate).toBeUndefined();
    expect(check.indeterminateFailures).toBeUndefined();
    expect(check.details).toContain('1 fail');
  });

  test('classified triage with only pre-existing failures passes and reports the exclusion', () => {
    const check = buildTriagedTestCheck({
      ...base,
      triage: { preExisting: ['a.test.ts', 'b.test.ts'], newFailures: [] },
    });
    expect(check.ok).toBe(true);
    expect(check.errorCount).toBe(0);
    expect(check.details).toBe('1 test command(s): passed (2 pre-existing failure(s) excluded)');
    expect(check.preExistingFailures).toEqual(['a.test.ts', 'b.test.ts']);
    expect(check.indeterminate).toBeUndefined();
  });

  test('classified triage with no pre-existing failures leaves preExistingFailures undefined', () => {
    const check = buildTriagedTestCheck({
      ...base,
      triage: { preExisting: [], newFailures: ['a.test.ts'] },
    });
    expect(check.preExistingFailures).toBeUndefined();
  });
});

// Task 2361 rows 2 and 6: an indeterminate outcome must never file an existing-failure concern.
describe('buildTriagedTestCheck — baseline runs disagreed (task 2361)', () => {
  test('rows 2 and 6 carry no preExistingFailures from a real triage', async () => {
    const main = mkdtempSync(join(tmpdir(), 'rapitas-t2361-report-'));
    try {
      const marks = [
        { kind: 'item-names' as const, names: ['A'] },
        { kind: 'bun-load-error' as const },
      ];
      for (const comparison of marks) {
        let baselineRuns = 0;
        const triage = await triageTestFailures('/w', '/w', ['a.test.ts'], {
          resolveBaseCommitFn: () => Promise.resolve('abc123'),
          getMainRepoRootFn: () => Promise.resolve(main),
          createWorktreeFn: (_root, dir) => {
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, 'a.test.ts'), '');
            return Promise.resolve(true);
          },
          setupWorktreeFn: () => Promise.resolve(true),
          removeWorktreeFn: () => Promise.resolve(),
          measureFileFn: (_file, root) => {
            // runs: current fails, baseline fails once, then passes
            const failed = root === '/w' || ++baselineRuns === 1;
            return Promise.resolve({ failed, comparison });
          },
        });
        const check = buildTriagedTestCheck({ ...base, triage });
        expect(baselineRuns).toBe(2);
        expect(check.preExistingFailures).toBeUndefined();
        expect(check.indeterminate).toBe(true);
      }
    } finally {
      rmSync(main, { recursive: true, force: true });
    }
  });

  test('mixed inconsistent result names the baseline disagreement', () => {
    const check = buildTriagedTestCheck({
      ...base,
      triage: {
        preExisting: ['a.test.ts'],
        newFailures: [],
        unattributed: ['b.test.ts'],
        unattributedReason: 'baseline-disagreed',
      },
    });
    expect(check.details).toContain('New failing test files: none');
    expect(check.details).toContain(
      'Unattributed (baseline runs disagreed or item names not comparable): b.test.ts',
    );
    expect(check.details).not.toContain('baseline unavailable');
    expect(check.preExistingFailures).toEqual(['a.test.ts']);
    expect(check.indeterminateFailures).toEqual(['b.test.ts']);
  });
});
