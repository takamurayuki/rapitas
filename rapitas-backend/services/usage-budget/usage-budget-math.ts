/**
 * usage-budget-math
 *
 * Pure functions for the usage aggregation: local day keys under a client
 * timezone offset and per-execution token counts. No I/O.
 */
import { TZ_OFFSET_MAX, TZ_OFFSET_MIN } from './usage-budget-types';

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/**
 * Parse the `tzOffsetMinutes` query value.
 *
 * @param raw - Raw query value / クエリの生値
 * @returns Offset in minutes (0 when absent), or null when invalid / 分単位のオフセット（不正時は null）
 */
export function parseTzOffset(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < TZ_OFFSET_MIN || n > TZ_OFFSET_MAX) return null;
  return n;
}

/** Shift an instant so its UTC fields read as the client's local wall clock. */
function toLocal(at: Date, tzOffsetMinutes: number): Date {
  return new Date(at.getTime() + tzOffsetMinutes * MINUTE_MS);
}

/**
 * Local calendar date (YYYY-MM-DD) of an instant.
 *
 * @param at - Instant / 時刻
 * @param tzOffsetMinutes - Client offset east of UTC / UTC からのオフセット（分）
 * @returns Local date key / ローカル日付キー
 */
export function localDateKey(at: Date, tzOffsetMinutes: number): string {
  return toLocal(at, tzOffsetMinutes).toISOString().slice(0, 10);
}

/**
 * Start (UTC instant) of the local day `daysBack` days before today.
 *
 * @param now - Current instant / 現在時刻
 * @param tzOffsetMinutes - Client offset east of UTC / UTC からのオフセット（分）
 * @param daysBack - 0 = today / 何日前か
 * @returns UTC instant of that local midnight / ローカル0時の UTC 時刻
 */
export function localDayStart(now: Date, tzOffsetMinutes: number, daysBack: number): Date {
  const local = toLocal(now, tzOffsetMinutes);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return new Date(midnight - daysBack * DAY_MS - tzOffsetMinutes * MINUTE_MS);
}

/**
 * Token count of one execution: the sum of the four per-class columns, falling
 * back to `tokensUsed` only when none of them was recorded.
 *
 * NOTE: The preference used to be the other way round (#1302). `tokensUsed` is
 * persisted as `existing + new` from the CLI's stream-json `result`, whose usage
 * is session-cumulative, so it double counts once an execution resumes; the four
 * per-class columns are overwritten with the latest snapshot and are correct.
 * The old fallback also summed input + output only, dropping the cache columns —
 * 99.3% of the tokens on this machine (measured 2026-10-31). Rows written before
 * the per-class columns existed carry only `tokensUsed`, hence the fallback.
 *
 * @param row - Token columns of an AgentExecution / トークン列
 * @returns Token count / トークン数
 */
export function resolveExecutionTokens(row: {
  tokensUsed: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
}): number {
  const perClass =
    (row.inputTokens ?? 0) +
    (row.outputTokens ?? 0) +
    (row.cacheReadInputTokens ?? 0) +
    (row.cacheCreationInputTokens ?? 0);
  if (perClass > 0) return perClass;
  return row.tokensUsed ?? 0;
}
