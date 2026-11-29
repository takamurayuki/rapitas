/**
 * jury-completion-seats test
 *
 * Task 1589 (plan 表 D の R0): the seats copied into a jury completion record
 * keep only seatId / role / verdict, drop malformed entries, and are absent
 * (undefined) when the review carried no seat list.
 */
import { describe, expect, test } from 'bun:test';
import { completionSeats } from './jury-completion-seats';

describe('completionSeats', () => {
  test('keeps seatId / role / verdict of each SeatRecord and nothing else', () => {
    expect(
      completionSeats([
        {
          seatId: 'reviewer-1',
          role: 'reviewer',
          tier: 'premium',
          provider: 'claude',
          model: 'x',
          verdict: 'pass',
          severity: 0,
          findingCount: 0,
        },
        { seatId: 'verifier', role: 'verifier', verdict: 'unknown', unknownReason: 'timeout' },
      ]),
    ).toEqual([
      { seatId: 'reviewer-1', role: 'reviewer', verdict: 'pass' },
      { seatId: 'verifier', role: 'verifier', verdict: 'unknown' },
    ]);
  });

  test.each([undefined, null, 'seats', { seatId: 'reviewer-1' }])(
    'returns undefined for a non-array (%p)',
    (v) => {
      expect(completionSeats(v)).toBeUndefined();
    },
  );

  test('drops entries missing a string seatId, role or verdict', () => {
    expect(
      completionSeats([
        { seatId: 'reviewer-1', role: 'reviewer' },
        { seatId: 2, role: 'reviewer', verdict: 'pass' },
        null,
        { seatId: 'reviewer-2', role: 'reviewer', verdict: 'fail' },
      ]),
    ).toEqual([{ seatId: 'reviewer-2', role: 'reviewer', verdict: 'fail' }]);
  });

  test('an empty list stays an empty list', () => {
    expect(completionSeats([])).toEqual([]);
  });
});
