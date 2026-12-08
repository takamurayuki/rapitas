/**
 * learning-effect/before-after
 *
 * Compares the rejections of one kind in the four weeks before and after a
 * learning arrived. Reports counts only; it does not claim causation.
 */
import type { RejectionKind } from './rejection-kind';
import { DAY_MS } from './rejection-weekly';

const WINDOW_MS = 28 * DAY_MS;

export type Verdict =
  | 'decreased'
  | 'not_decreased'
  | 'too_recent'
  | 'before_records'
  | 'unmapped'
  | 'undated';

export interface Comparison {
  verdict: Verdict;
  before: number | null;
  after: number | null;
  beforeDone: number | null;
  afterDone: number | null;
}

export interface ComparisonInput {
  kind: RejectionKind | null;
  at: Date | null;
  asOf: Date;
  firstRecordAt: Date | null;
  rejections: ReadonlyArray<{ kind: RejectionKind; createdAt: Date }>;
  /** Completion times of done tasks, printed beside the counts. */
  completions: readonly Date[];
}

/**
 * Count [D-28d, D) against [D, D+28d).
 *
 * @param input - Kind, arrival time and the data / 種類と日付とデータ
 * @returns Verdict and counts; a count that cannot be known is null / 判定と件数
 */
export function compareBeforeAfter(input: ComparisonInput): Comparison {
  const { kind, at, asOf, firstRecordAt } = input;
  const none = { before: null, after: null, beforeDone: null, afterDone: null };
  if (!at) return { verdict: 'undated', ...none };

  const mid = at.getTime();
  const within = (d: Date, from: number) => d.getTime() >= from && d.getTime() < from + WINDOW_MS;
  const rejectionsFrom = (from: number) =>
    kind === null
      ? null
      : input.rejections.filter((r) => r.kind === kind && within(r.createdAt, from)).length;
  const doneFrom = (from: number) => input.completions.filter((d) => within(d, from)).length;
  const before = rejectionsFrom(mid - WINDOW_MS);
  const beforeDone = doneFrom(mid - WINDOW_MS);

  if (mid + WINDOW_MS > asOf.getTime()) {
    return { verdict: 'too_recent', before, after: null, beforeDone, afterDone: null };
  }
  const after = rejectionsFrom(mid);
  const counts = { before, after, beforeDone, afterDone: doneFrom(mid) };
  if (before === null || after === null) return { verdict: 'unmapped', ...counts };
  if (!firstRecordAt || firstRecordAt.getTime() > mid - WINDOW_MS) {
    return { verdict: 'before_records', ...counts };
  }
  return { verdict: after < before ? 'decreased' : 'not_decreased', ...counts };
}
