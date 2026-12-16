/**
 * verify-rounds-count tests
 *
 * The count of bounces since the last plan approval (task 1953): which causes count,
 * where the count restarts, and how ties and unreadable rows are read.
 */
import { describe, test, expect } from 'bun:test';
import {
  summarizeRoundsSinceApproval,
  type RoundRow,
} from '../../services/workflow/verify-rounds-count';

const T0 = Date.parse('2026-12-16T00:00:00Z');
const row = (id: number, cause: string, reason?: string, at: number = id): RoundRow => ({
  id,
  cause,
  createdAt: new Date(T0 + at * 1000),
  metadata: reason === undefined ? null : JSON.stringify({ reason }),
});

describe('summarizeRoundsSinceApproval', () => {
  test('counts all repairs without approval', () => {
    const r = summarizeRoundsSinceApproval([
      row(1, 'verify_repair', 'a'),
      row(2, 'verify_repair', 'b'),
    ]);
    expect(r.reasons).toEqual(['a', 'b']);
  });

  test('recount after re-approval', () => {
    const r = summarizeRoundsSinceApproval([
      row(1, 'verify_repair', 'a'),
      row(2, 'auto_approve_plan'),
      row(3, 'verify_repair', 'b'),
      row(4, 'manual_plan_approved'),
      row(5, 'verify_repair', 'c'),
    ]);
    expect(r.reasons).toEqual(['c']);
  });

  test('duplicate repair is not counted', () => {
    const r = summarizeRoundsSinceApproval([
      row(1, 'auto_approve_plan'),
      row(2, 'verify_repair', 'a'),
      row(3, 'verify_repair_duplicate', 'a'),
      row(4, 'verify_repair_duplicate', 'a'),
    ]);
    expect(r.reasons).toEqual(['a']);
  });

  test('same-timestamp ordering', () => {
    // Approval and bounce share a millisecond: the larger id is later, whatever order the rows arrive in.
    const approvalFirst = summarizeRoundsSinceApproval([
      row(2, 'verify_repair', 'after', 5),
      row(1, 'auto_approve_plan', undefined, 5),
    ]);
    expect(approvalFirst.reasons).toEqual(['after']);
    const bounceFirst = summarizeRoundsSinceApproval([
      row(2, 'auto_approve_plan', undefined, 5),
      row(1, 'verify_repair', 'before', 5),
    ]);
    expect(bounceFirst.reasons).toEqual([]);
  });

  test('a continue answer counts only after the last approval', () => {
    expect(
      summarizeRoundsSinceApproval([
        row(1, 'verify_rounds_continue'),
        row(2, 'auto_approve_plan'),
        row(3, 'verify_repair', 'a'),
      ]).continued,
    ).toBe(false);
    expect(
      summarizeRoundsSinceApproval([row(1, 'auto_approve_plan'), row(2, 'verify_rounds_continue')])
        .continued,
    ).toBe(true);
  });

  test('empty input and unreadable metadata', () => {
    expect(summarizeRoundsSinceApproval([])).toEqual({ reasons: [], continued: false });
    const broken: RoundRow = {
      id: 1,
      cause: 'verify_repair',
      createdAt: new Date(T0),
      metadata: '{',
    };
    expect(summarizeRoundsSinceApproval([broken]).reasons).toEqual(['']);
  });
});
