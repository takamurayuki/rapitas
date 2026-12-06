/**
 * Post-merge defects route
 *
 * `GET /supervision/post-merge-defects?from&to`: auto-merge count, post-merge
 * defect count, two rates and per-task evidence for a period. Read-only.
 * Only the leaf I/O (DB read, gh, git) can be replaced in tests; the CI history
 * and follow-up fetchers are always the real ones, so the route can never be
 * built with signal (a) unwired.
 */
import { Elysia, t } from 'elysia';
import { createLogger } from '../../config/logger';
import {
  createGhCiHistoryFetcher,
  createGitFollowUpFetcher,
  fetchMergedPopulation,
  runGh,
  runGit,
  type CommandRunner,
  type Limits,
  type MergedTask,
} from '../../services/supervision/post-merge-defect-evidence';
import { computePostMergeDefectRate } from '../../services/supervision/post-merge-defect-rate';

const log = createLogger('routes:post-merge-defects');

const DAY_MS = 86_400_000;
export const DEFAULT_PERIOD_DAYS = 30;
export const MAX_PERIOD_DAYS = 90;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** Date.parse rolls 2026-02-30 over to March; only accept days that exist. */
function isRealCalendarDay(ymd: string): boolean {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Leaf I/O that tests may replace; everything above it is fixed production wiring. */
export interface PostMergeDefectsIo {
  readPopulation?: (from: Date, to: Date) => Promise<MergedTask[]>;
  runGh?: CommandRunner;
  runGit?: CommandRunner;
  limits?: Limits;
  now?: () => number;
}

type PeriodResult = { ok: true; from: Date; to: Date } | { ok: false; error: string };

/**
 * Validates the query period; a date-only `to` covers that whole UTC day.
 *
 * @param q - Raw query values / クエリ値
 * @param nowMs - Current time in ms / 現在時刻
 * @returns The period or an error message / 期間またはエラー文
 */
export function parsePeriod(q: { from?: string; to?: string }, nowMs: number): PeriodResult {
  const parse = (v: string, endOfDay: boolean): number => {
    if (!ISO_PATTERN.test(v) || !isRealCalendarDay(v.slice(0, 10))) return Number.NaN;
    return DATE_ONLY.test(v) && endOfDay ? Date.parse(v) + DAY_MS - 1 : Date.parse(v);
  };
  const to = q.to === undefined ? nowMs : parse(q.to, true);
  const from = q.from === undefined ? to - DEFAULT_PERIOD_DAYS * DAY_MS : parse(q.from, false);
  if (Number.isNaN(from) || Number.isNaN(to)) {
    return { ok: false, error: 'from / to は ISO 日付（例 2026-12-01）で指定してください。' };
  }
  if (from > to) return { ok: false, error: 'from は to 以前にしてください。' };
  if (to - from > MAX_PERIOD_DAYS * DAY_MS) {
    return { ok: false, error: `期間は最大 ${MAX_PERIOD_DAYS} 日までです。` };
  }
  return { ok: true, from: new Date(from), to: new Date(to) };
}

/**
 * Builds the route with the production wiring (gh + git + DB).
 *
 * @param io - Optional leaf I/O replacements (tests) / 末端 I/O の差し替え（テスト用）
 * @returns The Elysia plugin / ルート
 */
export function createPostMergeDefectsRoutes(io: PostMergeDefectsIo = {}) {
  const deps = {
    readPopulation: io.readPopulation ?? fetchMergedPopulation,
    fetchCiHistory: createGhCiHistoryFetcher(io.runGh ?? runGh),
    fetchFollowUps: createGitFollowUpFetcher(io.runGit ?? runGit),
    limits: io.limits,
    now: io.now,
  };
  return new Elysia({ prefix: '/supervision' }).get(
    '/post-merge-defects',
    async ({ query, set }) => {
      const period = parsePeriod(query, (io.now ?? Date.now)());
      if (!period.ok) {
        set.status = 400;
        return { success: false, error: period.error };
      }
      try {
        const report = await computePostMergeDefectRate(period, deps);
        return { success: true, ...report };
      } catch (err) {
        log.error({ err }, 'post-merge defect report failed');
        set.status = 500;
        return { success: false, error: 'マージ後不具合の集計に失敗しました。' };
      }
    },
    { query: t.Object({ from: t.Optional(t.String()), to: t.Optional(t.String()) }) },
  );
}

export const postMergeDefectsRoutes = createPostMergeDefectsRoutes();

export default postMergeDefectsRoutes;
