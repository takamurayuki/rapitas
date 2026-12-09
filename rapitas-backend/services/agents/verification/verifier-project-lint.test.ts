/**
 * verifier-project-lint.test
 *
 * mergeChecks for the `test` kind: the failed-case count and exit code measured
 * per project (task 1699) survive the merge, and a part without a count makes
 * the total unmeasured instead of under-counting.
 */
import { describe, expect, test } from 'bun:test';
import { mergeChecks } from './verifier-project-lint';
import type { VerificationCheck } from './verification-check-types';

const part = (over: Partial<VerificationCheck> = {}): VerificationCheck => ({
  name: 'test',
  ran: true,
  ok: true,
  errorCount: 0,
  details: 'ok',
  passedCount: 2,
  failedCount: 0,
  exitCode: 0,
  ...over,
});

describe('mergeChecks failedCount / exitCode (task 1699)', () => {
  test('sums failedCount and keeps the worst exit code across projects', () => {
    const merged = mergeChecks('test', [
      part(),
      part({ ok: false, errorCount: 1, failedCount: 3, exitCode: 1, passedCount: 4 }),
    ]);
    expect(merged).toMatchObject({
      ran: true,
      ok: false,
      passedCount: 6,
      failedCount: 3,
      exitCode: 1,
    });
  });

  test('one project without a failedCount leaves the total unmeasured', () => {
    const merged = mergeChecks('test', [
      part({ failedCount: 2 }),
      part({ failedCount: undefined }),
    ]);
    expect(merged.failedCount).toBeUndefined();
    expect(merged.exitCode).toBe(0);
  });

  test('a single measured project passes its values through, zero included', () => {
    expect(mergeChecks('test', [part()])).toMatchObject({ failedCount: 0, exitCode: 0 });
  });

  test('parts that did not run contribute nothing', () => {
    const merged = mergeChecks('test', [part({ ran: false, failedCount: 9, exitCode: 9 })]);
    expect(merged.ran).toBe(false);
    expect(merged.failedCount).toBeUndefined();
    expect(merged.exitCode).toBeUndefined();
  });

  test('a part refused before running (ran=false, ok=false) still fails the merge', () => {
    const refused = part({ ran: false, ok: false, errorCount: 2, details: 'refused: x' });
    for (const parts of [[refused], [part(), refused]]) {
      const merged = mergeChecks('test', parts);
      expect(merged.ok).toBe(false);
      expect(merged.errorCount).toBe(2);
      expect(merged.details).toContain('refused: x');
    }
    const alone = mergeChecks('test', [refused]);
    expect(alone.ran).toBe(false);
    expect(alone.passedCount).toBeUndefined();
  });

  test('kinds other than test never carry the measurement', () => {
    const merged = mergeChecks('lint', [part({ name: 'lint' })]);
    expect(merged.failedCount).toBeUndefined();
    expect(merged.exitCode).toBeUndefined();
  });
});

describe('mergeChecks bulkRun (task 1864)', () => {
  const bulkRun = {
    unstable: true as const,
    exitCode: 3,
    failedFiles: ['a.test.ts'],
    outputTail: 'tail',
  };

  test('mergeChecks: no bulkRun leaves output unchanged', () => {
    const merged = mergeChecks('test', [part(), part()]);
    expect('bulkRun' in merged).toBe(false);
  });

  test('mergeChecks: carries bulkRun to the merged test check', () => {
    const merged = mergeChecks('test', [
      part({ bulkRun, exitCode: undefined }),
      part({
        bulkRun: { ...bulkRun, exitCode: 9, failedFiles: ['b.test.ts'], outputTail: 'other' },
      }),
    ]);
    expect(merged.bulkRun).toEqual({ ...bulkRun, failedFiles: ['a.test.ts', 'b.test.ts'] });
    expect(merged).toMatchObject({ ok: true, errorCount: 0, passedCount: 4 });
    expect(merged.unverifiable).toBeUndefined();
  });
});

describe('mergeChecks bulkRun on an unverifiable part (task 1864)', () => {
  test('the evidence of a part that did not run (unreadable count) reaches the merged check', () => {
    const merged = mergeChecks('test', [
      part({
        ran: false,
        ok: false,
        unverifiable: true,
        passedCount: undefined,
        bulkRun: { unstable: true, exitCode: 3, failedFiles: [], outputTail: 'ROOTCAUSE' },
      }),
    ]);
    expect(merged.unverifiable).toBe(true);
    expect(merged.bulkRun?.outputTail).toBe('ROOTCAUSE');
  });
});
