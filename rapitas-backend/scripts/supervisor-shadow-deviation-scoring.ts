/**
 * supervisor-shadow-deviation-scoring
 *
 * Pure counting for scripts/supervisor-shadow-deviation.ts: shadow-answer
 * questions by who moved off the recommended option. NOT responsible for
 * reading the DB.
 */
import type {
  DeviationKind,
  ShadowRow,
  ShadowVariantName,
} from '../services/supervision/shadow/shadow-types';

export type DeviationBucket = DeviationKind | 'unknown';

export interface DeviationReport {
  variant: ShadowVariantName;
  /** Questions by kind; judged rows without stored kinds count once each as unknown. */
  questions: Record<DeviationBucket, number>;
  /** Judged rows whose whole answer was a mismatch. */
  mismatchedAnswers: number;
  /** Rows that could not be parsed. */
  unreadable: number;
}

/**
 * Count the questions of the judged rows by kind.
 *
 * @param rows - Stored shadow rows. / 影の回答の行
 * @param variant - Which draft to count. / 数える回答案
 * @param unreadable - Rows that could not be parsed. / 読めない行の件数
 * @returns Counts by kind. / 種類ごとの件数
 */
export function countDeviations(
  rows: ShadowRow[],
  variant: ShadowVariantName,
  unreadable: number,
): DeviationReport {
  const questions: Record<DeviationBucket, number> = {
    match: 0,
    operator_deviated: 0,
    rapi_deviated: 0,
    both_deviated: 0,
    no_recommendation: 0,
    unknown: 0,
  };
  let mismatchedAnswers = 0;
  for (const row of rows) {
    // Same scope as the delegation rates: judged, and not a question for a person.
    if (row.state !== 'judged' || row.needsHuman) continue;
    const verdict = row.verdicts?.[variant].verdict;
    if (verdict !== 'match' && verdict !== 'mismatch') continue;
    if (verdict === 'mismatch') mismatchedAnswers += 1;
    const kinds = row.deviations?.[variant];
    if (!kinds) {
      questions.unknown += 1;
      continue;
    }
    for (const d of kinds) questions[d.kind] += 1;
  }
  return { variant, questions, mismatchedAnswers, unreadable };
}
