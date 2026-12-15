/**
 * Supervision Bounce Weekly Handler
 *
 * GET /agents/supervision/bounce-weekly reads a stored weekly report; POST
 * rebuilds the given weeks. Input checks only; the work lives in
 * services/reporting/bounce-weekly.
 */
import { createLogger } from '../../../config/logger';
import {
  WEEK_MS,
  lastEndedWeek,
  parseWeekStart,
  weekKey,
} from '../../../services/reporting/bounce-weekly/week-window';
import {
  generateWeeklyReport,
  getWeeklyReport,
} from '../../../services/reporting/bounce-weekly/weekly-report-service';

const log = createLogger('routes:supervision-bounce-weekly');

const MAX_REBUILD_WEEKS = 12;
const BAD_WEEK = 'week must be the Monday (YYYY-MM-DD) of a week that has ended';

type Ctx = { set: { status?: number | string }; query?: unknown; body?: unknown };

/** The week start, only when it is a Monday of an ended week. */
function endedWeek(value: unknown, now: Date): Date | null {
  const start = parseWeekStart(value);
  return start && start <= lastEndedWeek(now) ? start : null;
}

/**
 * Handle GET /agents/supervision/bounce-weekly?week=YYYY-MM-DD.
 *
 * @param ctx - Elysia context / コンテキスト
 * @returns The report; 400 for a bad week, 404 when not built / 週次レポート
 */
export async function handleGetBounceWeekly(ctx: Ctx) {
  const now = new Date();
  const requested = (ctx.query as { week?: unknown } | undefined)?.week;
  const week = requested === undefined ? lastEndedWeek(now) : endedWeek(requested, now);
  if (!week) {
    ctx.set.status = 400;
    return { error: BAD_WEEK };
  }
  try {
    const report = await getWeeklyReport(week);
    if (report) return report;
    ctx.set.status = 404;
    return { error: `No report for ${weekKey(week)}` };
  } catch (err) {
    log.error({ err }, '[bounce-weekly] Failed to read the report');
    ctx.set.status = 500;
    return { error: 'Failed to read the weekly report' };
  }
}

/**
 * Handle POST /agents/supervision/bounce-weekly with { from, to? }.
 *
 * @param ctx - Elysia context / コンテキスト
 * @returns Rebuilt weeks; 400 for a bad range / 作り直した週
 */
export async function handleRebuildBounceWeekly(ctx: Ctx) {
  const now = new Date();
  const body = (ctx.body ?? {}) as { from?: unknown; to?: unknown };
  const from = endedWeek(body.from, now);
  const to = body.to === undefined ? from : endedWeek(body.to, now);
  const count = from && to ? (to.getTime() - from.getTime()) / WEEK_MS + 1 : 0;
  if (!from || count < 1 || count > MAX_REBUILD_WEEKS) {
    ctx.set.status = 400;
    return { error: `from/to: ${BAD_WEEK}, from <= to, at most ${MAX_REBUILD_WEEKS} weeks` };
  }
  const rebuilt: string[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const week = new Date(from.getTime() + i * WEEK_MS);
      await generateWeeklyReport(week, { overwrite: true });
      rebuilt.push(weekKey(week));
    }
    return { rebuilt };
  } catch (err) {
    log.error({ err, rebuilt }, '[bounce-weekly] Failed to rebuild');
    ctx.set.status = 500;
    return { error: 'Failed to rebuild the weekly report', rebuilt };
  }
}
