/**
 * before-after テスト
 *
 * 受入条件4、5: 前後4週の件数、期間不足、対応不明。
 */
import { describe, expect, it } from 'bun:test';
import { compareBeforeAfter } from './before-after';

const DAY = 86_400_000;
const AS_OF = new Date('2026-12-05T00:00:00Z');
const AT = new Date(AS_OF.getTime() - 40 * DAY);
const rel = (days: number, ms = 0) => new Date(AT.getTime() + days * DAY + ms);
const rej = (days: number, ms = 0) => ({ kind: 'ci_failure' as const, createdAt: rel(days, ms) });

const base = {
  kind: 'ci_failure' as const,
  at: AT,
  asOf: AS_OF,
  firstRecordAt: rel(-100),
  rejections: [rej(-28), rej(-1), rej(0)],
  completions: [rel(-2), rel(2), rel(3)],
};

describe('compareBeforeAfter', () => {
  it('前 [D-28, D) と後 [D, D+28) を数え、完了数を併記する', () => {
    expect(compareBeforeAfter(base)).toEqual({
      verdict: 'decreased',
      before: 2,
      after: 1,
      beforeDone: 1,
      afterDone: 2,
    });
  });

  it('窓の外と別の種類は数えない', () => {
    const result = compareBeforeAfter({
      ...base,
      rejections: [rej(-28, -1), rej(28), { kind: 'other', createdAt: rel(1) }],
    });
    expect([result.before, result.after]).toEqual([0, 0]);
    expect(result.verdict).toBe('not_decreased');
  });

  it('後と前が同数なら減っていない', () => {
    const result = compareBeforeAfter({ ...base, rejections: [rej(-1), rej(1)] });
    expect(result.verdict).toBe('not_decreased');
  });

  it('後ろ4週が未経過なら期間不足で、後の件数を書かない', () => {
    const result = compareBeforeAfter({ ...base, asOf: rel(28, -1) });
    expect([result.verdict, result.after, result.afterDone]).toEqual(['too_recent', null, null]);
    expect(compareBeforeAfter({ ...base, asOf: rel(28) }).verdict).toBe('decreased');
  });

  it('前の窓が記録開始前なら判定しない', () => {
    expect(compareBeforeAfter({ ...base, firstRecordAt: rel(-28, 1) }).verdict).toBe(
      'before_records',
    );
    expect(compareBeforeAfter({ ...base, firstRecordAt: rel(-28) }).verdict).toBe('decreased');
    expect(compareBeforeAfter({ ...base, firstRecordAt: null }).verdict).toBe('before_records');
  });

  it('種類が決まらなければ対応不明、日付が無ければ日付不明', () => {
    expect(compareBeforeAfter({ ...base, kind: null }).verdict).toBe('unmapped');
    expect(compareBeforeAfter({ ...base, at: null }).verdict).toBe('undated');
  });
});
