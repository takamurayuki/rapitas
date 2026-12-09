/**
 * verify-repair-duplicate.test
 *
 * Pure behaviour of how a late rejection's reason is folded into the one
 * already stored with the repair in flight.
 */
import { describe, expect, test } from 'bun:test';
import { composeDuplicateReason } from './verify-repair-duplicate';
import { foldDuplicateReasons } from './verify-repair-duplicate-support';

describe('composeDuplicateReason', () => {
  test('keeps the original reason when the late one is already contained', () => {
    expect(composeDuplicateReason('A and B', 'B')).toEqual({ reason: 'A and B', appended: false });
  });

  test('appends a reason the first one did not say', () => {
    const r = composeDuplicateReason('A', 'C');
    expect(r.appended).toBe(true);
    expect(r.reason).toContain('A');
    expect(r.reason).toContain('C');
  });

  test('an empty late reason adds nothing', () => {
    expect(composeDuplicateReason('A', '  ')).toEqual({ reason: 'A', appended: false });
  });
});

describe('foldDuplicateReasons', () => {
  const fold = (base: string, prior: string[], next: string) =>
    foldDuplicateReasons(base, prior, next, composeDuplicateReason);

  test('keeps the base, every earlier extra and the new one', () => {
    const r = fold('BASE', ['ONE'], 'TWO');
    for (const part of ['BASE', 'ONE', 'TWO']) expect(r.reason).toContain(part);
    expect(r.appended).toBe(true);
    expect(r.accumulatedCount).toBe(2);
  });

  test('a resent extra changes nothing', () => {
    const r = fold('BASE', ['ONE', 'TWO'], 'ONE');
    expect(r.appended).toBe(false);
    expect(r.accumulatedCount).toBe(2);
  });

  test('without earlier duplicates it is the single-step result', () => {
    expect(fold('BASE', [], 'BASE')).toEqual({
      reason: 'BASE',
      appended: false,
      accumulatedCount: 0,
    });
  });
});
