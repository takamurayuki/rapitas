/**
 * watch-metrics-trend
 *
 * The four 24h windows of the watch numbers and the "worse for three days in a
 * row" rule (task 1651). Pure; not responsible for reading any data.
 */

/** Length of one window. */
export const DAY_MS = 24 * 60 * 60 * 1000;
/** Four windows give three day-over-day comparisons. */
export const WINDOW_COUNT = 4;

/** Which way a number moves when things get worse. */
export type WorseDirection = 'up' | 'down';

/** One value per window, newest first. */
export type Series = number[];

/** A series of zeros, one per window. */
export function zeroSeries(): Series {
  return Array.from({ length: WINDOW_COUNT }, () => 0);
}

/**
 * Window a moment falls into, counting back from `now`.
 *
 * @param at - Moment to place / 対象の時刻
 * @param now - Anchor of the newest window / 基準時刻
 * @returns 0 for the last 24h, up to 3; null outside the four windows / 窓番号
 */
export function windowIndex(at: Date, now: Date): number | null {
  const age = now.getTime() - at.getTime();
  if (age < 0 || age >= WINDOW_COUNT * DAY_MS) return null;
  return Math.floor(age / DAY_MS);
}

/**
 * Count items per window.
 *
 * @param dates - Moments; null is skipped / 時刻の一覧
 * @param now - Anchor time / 基準時刻
 * @returns Counts, newest window first / 窓ごとの件数
 */
export function countByWindow(dates: Array<Date | null>, now: Date): Series {
  const out = zeroSeries();
  for (const at of dates) {
    const i = at ? windowIndex(at, now) : null;
    if (i !== null) out[i]!++;
  }
  return out;
}

/**
 * Whether each of the last three days was worse than the day before it. An equal
 * or missing value is never "worse".
 *
 * @param series - Values, newest first / 新しい順の値
 * @param direction - Which way is bad / 悪化の向き
 * @returns True after three worse days in a row / 3日連続で悪化したか
 */
export function isWorsening(
  series: ReadonlyArray<number | null>,
  direction: WorseDirection,
): boolean {
  if (series.length < WINDOW_COUNT) return false;
  for (let i = 0; i < WINDOW_COUNT - 1; i++) {
    const newer = series[i];
    const older = series[i + 1];
    if (newer == null || older == null) return false;
    if (direction === 'up' ? newer <= older : newer >= older) return false;
  }
  return true;
}
