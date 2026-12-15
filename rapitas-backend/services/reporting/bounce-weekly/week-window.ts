/**
 * week-window
 *
 * Calendar weeks in Japan time (Monday 00:00 up to the next Monday 00:00,
 * half-open). Computed with a fixed UTC+9 offset so the machine's time zone
 * never moves a boundary. Not responsible for counting anything.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;
export const WEEK_MS = 7 * DAY_MS;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const WEEK_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The YYYY-MM-DD of an instant in Japan time.
 *
 * @param instant - Any instant / 時刻
 * @returns Date string / 日本時間の日付
 */
export function weekKey(instant: Date): string {
  return new Date(instant.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Monday 00:00 JST of the week holding the instant.
 *
 * @param instant - Any instant / 時刻
 * @returns Start of its week / その週の開始時刻
 */
export function weekStartOf(instant: Date): Date {
  const jst = new Date(instant.getTime() + JST_OFFSET_MS);
  const sinceMonday = (jst.getUTCDay() + 6) % 7;
  const midnight = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate());
  return new Date(midnight - sinceMonday * DAY_MS - JST_OFFSET_MS);
}

/**
 * Parse a week given as its Monday.
 *
 * @param value - YYYY-MM-DD / 週の開始日
 * @returns Start of the week, or null unless the value is a real Monday / 月曜でなければ null
 */
export function parseWeekStart(value: unknown): Date | null {
  if (typeof value !== 'string' || !WEEK_PATTERN.test(value)) return null;
  const start = new Date(`${value}T00:00:00+09:00`);
  if (Number.isNaN(start.getTime())) return null;
  // The round trip rejects rolled-over dates such as 11-31 as well as non-Mondays.
  return weekKey(weekStartOf(start)) === value ? start : null;
}

/**
 * The most recent week that has already ended.
 *
 * @param now - Current time / 現在時刻
 * @returns Start of that week / 直前の週の開始時刻
 */
export function lastEndedWeek(now: Date): Date {
  return new Date(weekStartOf(now).getTime() - WEEK_MS);
}
