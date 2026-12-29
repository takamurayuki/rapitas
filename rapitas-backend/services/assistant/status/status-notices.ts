/**
 * StatusNotices
 *
 * The two sections of "what is running" built from notifications: what is still
 * unread, and today's daily report. Reads only; nothing is marked as read.
 */
import { jstDayStart } from './bounce-rate';
import { FETCH_FAILED, section, type StatusSection } from './status-sections';
import type { StatusSource } from './status-source';

/** Most titles of unread notifications one answer lists. */
const UNREAD_TITLE_LIMIT = 5;

/** A failed section names itself, so the line reads on its own. */
function named(built: StatusSection, label: string): StatusSection {
  return built.failed ? { ...built, lines: [`${label}: ${FETCH_FAILED}`] } : built;
}

/**
 * Unread notifications other than the daily report: the count and the newest titles.
 *
 * @param source - Where to read from / 読み取り元
 * @returns The section / 未読の知らせの節
 */
export async function unreadNotices(source: StatusSource): Promise<StatusSection> {
  const built = await section('unreadNotices', async () => {
    const { total, titles } = await source.readUnreadNotices(UNREAD_TITLE_LIMIT);
    // Count and titles are two reads: a notice written between them must not
    // make the answer say "none" above a title.
    const count = Math.max(total, titles.length);
    if (count === 0) return { lines: ['未読の知らせはありません'] };
    const rest = count - titles.length;
    return {
      lines: [`未読の知らせ ${count}件`, ...titles],
      ...(rest > 0 ? { notes: [`ほか${rest}件`] } : {}),
    };
  });
  return named(built, '未読の知らせ');
}

/**
 * The newest daily report written during today in JST.
 *
 * @param source - Where to read from / 読み取り元
 * @returns The section / 今日の日報の節
 */
export async function dailyReport(source: StatusSource): Promise<StatusSection> {
  const built = await section('dailyReport', async () => {
    const message = await source.readDailyReport(jstDayStart(source.now()));
    return { lines: [message ?? '今日の日報はまだありません'] };
  });
  return named(built, '今日の日報');
}
