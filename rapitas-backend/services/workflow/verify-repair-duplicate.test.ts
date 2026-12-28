/**
 * verify-repair-duplicate.test
 *
 * Pure behaviour of how a late rejection's reason is folded into the one
 * already stored with the repair in flight.
 */
import { describe, expect, test } from 'bun:test';
import { composeDuplicateReason } from './verify-repair-duplicate';
import { classifyDuplicate, foldDuplicateReasons } from './verify-repair-duplicate-support';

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

describe('classifyDuplicate (the six rows of the table)', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const cases: Array<[string, boolean, string | null, string | null, string]> = [
    ['not started, same code', false, A, A, 'duplicate'],
    ['not started, code differs', false, A, B, 'count'],
    ['not started, new sha unreadable', false, A, null, 'count'],
    ['not started, base sha unreadable', false, null, A, 'count'],
    ['not started, both unreadable', false, null, null, 'count'],
    ['started, same code', true, A, A, 'late'],
    ['started, code differs', true, A, B, 'count'],
    ['started, new sha unreadable', true, A, null, 'late'],
    ['started, base sha unreadable', true, null, A, 'late'],
    ['started, both unreadable', true, null, null, 'late'],
  ];
  for (const [name, started, baseSha, newSha, expected] of cases)
    test(name, () => {
      expect(classifyDuplicate({ started, baseSha, newSha })).toBe(expected);
    });
});

// 2348 on 12-28: the verifier first saved verify.md without its claim (bounce 2, claim-missing),
// then saved it again with the claim and no implementer in between; that second verdict was
// counted as bounce 3 because the claim-missing bounce had no sha to compare.
describe('classifyDuplicate after a claim-missing bounce', () => {
  const A = 'a'.repeat(40);
  test('not started, base was only a missing claim, new sha readable: duplicate', () => {
    expect(
      classifyDuplicate({ started: false, baseSha: null, newSha: A, baseClaimMissing: true }),
    ).toBe('duplicate');
  });
  test('not started, base was only a missing claim, new sha unreadable: count', () => {
    expect(
      classifyDuplicate({ started: false, baseSha: null, newSha: null, baseClaimMissing: true }),
    ).toBe('count');
  });
  test('started, base was only a missing claim: late, as before', () => {
    expect(
      classifyDuplicate({ started: true, baseSha: null, newSha: A, baseClaimMissing: true }),
    ).toBe('late');
  });
  test('a base unreadable for another reason still counts', () => {
    expect(
      classifyDuplicate({ started: false, baseSha: null, newSha: A, baseClaimMissing: false }),
    ).toBe('count');
  });
});
