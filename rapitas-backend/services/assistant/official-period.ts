/**
 * official-period
 *
 * Checks a quoted passage against the page it is said to come from, and reads
 * the period out of it. The model's own dates are never used: calendar
 * conversion is what it gets wrong. Not responsible for fetching.
 */

/** A period stated by an official page. */
export interface Period {
  /** YYYY-MM-DD */
  start: string;
  /** YYYY-MM-DD */
  end: string;
}

/** Western year of 令和 N is this plus N. */
const REIWA_OFFSET = 2018;

// NOTE: `年(?!度)` — 令和8年度 and 2027年度 name a fiscal year, not the year of a date.
const DATE = /(?:(\d{4})年(?!度)|令和(\d{1,2}|元)年(?!度))?(?<!\d)(\d{1,2})月(\d{1,2})日/g;
// What may stand between a start and an end: an optional time, then a range mark.
// Two dates joined by anything else (掲載/更新, two events) are not a period.
const RANGE_JOIN = /^(?:正午|\d{1,2}(?::\d{2}|時(?:\d{1,2}分)?))?(?:~|から|[-–—―−])$/;
const WEEKDAY_NOTE = /\([月火水木金土日](?:曜日?)?(?:[・,、][^()]{0,10})?\)/g;

/**
 * The form two spellings of the same passage share: NFKC, no spaces, one tilde.
 *
 * @param text - Any passage / 任意の文章
 * @returns The comparable form / 比較用の形
 */
export function comparable(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, '').replace(/〜/g, '~');
}

/**
 * The form two spellings of one thing's name share: width, case and outer spaces.
 *
 * @param name - A thing a step uses, makes or obtains / 手順が扱う物の名前
 * @returns The comparable form / 比較用の形
 */
export function nameKey(name: string): string {
  return name.normalize('NFKC').trim().toLowerCase();
}

/**
 * The form 「科目A」「科目A群」「科目Ａ試験」 share. The drafted steps and the page
 * extraction are separate model calls, so their labels differ in such ways.
 *
 * @param subject - A subject label / 科目名
 * @returns The comparable form / 比較用の形
 */
export function subjectKey(subject: string): string {
  return comparable(subject).toLowerCase().replace(/試験$/, '').replace(/群$/, '');
}

/**
 * Whether the page really says the quoted passage.
 *
 * @param quote - What the model says the page says / モデルの抜き書き
 * @param body - The text read from the page / ページの本文
 * @returns true only when the passage is there / 本文にあれば true
 */
export function isQuoted(quote: string, body: string): boolean {
  const needle = comparable(quote);
  return needle.length > 0 && comparable(body).includes(needle);
}

/** YYYY-MM-DD for a day that exists, else null. */
function isoDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

/**
 * Read a period out of a passage holding exactly two dates joined as a range,
 * the first with a year. No year is ever assumed for the start.
 *
 * @param quote - A passage checked with {@link isQuoted} / 照合済みの抜き書き
 * @returns The period, or null when it cannot be read for certain / 読めなければ null
 */
export function readPeriod(quote: string): Period | null {
  const text = comparable(quote).replace(WEEKDAY_NOTE, '');
  const found = [...text.matchAll(DATE)];
  if (found.length !== 2) return null;
  const between = text.slice(found[0].index + found[0][0].length, found[1].index);
  if (!RANGE_JOIN.test(between)) return null;
  const [from, to] = found.map(([, western, reiwa, month, day]) => ({
    year: western
      ? Number(western)
      : reiwa
        ? REIWA_OFFSET + (reiwa === '元' ? 1 : Number(reiwa))
        : undefined,
    month: Number(month),
    day: Number(day),
  }));
  if (from.year === undefined) return null;
  // An omitted end year is the start's, or the next one when the period crosses new year.
  const wraps = to.month < from.month || (to.month === from.month && to.day < from.day);
  const start = isoDate(from.year, from.month, from.day);
  const end = isoDate(to.year ?? from.year + (wraps ? 1 : 0), to.month, to.day);
  return start && end && end >= start ? { start, end } : null;
}
