/**
 * improvement-metrics
 *
 * Counts each target number over a period. A number that cannot be read for the
 * whole period is null, never zero. Pure: not responsible for reading.
 */
import { classifyBounce } from './bounce-group-rules';
import type { MetricId, ReportTask } from './improvement-catalog';
import { bounceRows, completedTaskCount, type ReportRow } from './weekly-bounce-table';

export const TIMEOUT_CAUSE = 'wall_clock_timeout';
export const CONFLICT_FILED_CAUSE = 'auto_merge_conflict_filed';
/** Publish stops that are a conflict only when their reason says so. */
export const PUBLISH_STOP_CAUSES: readonly string[] = [
  'verify_pr_not_created',
  'ci_repair_publish_failed',
];
const CONFLICT_REASON = /merge conflict|マージ競合|マージコンフリクト/i;

/** One `task.deferred` / `parallel_rejected` line of the cycle log. */
export interface Deferral {
  taskId: number;
  at: Date;
}

export interface MetricInput {
  rows: readonly ReportRow[];
  tasks: readonly ReportTask[];
  /** null when the cycle log could not be read at all. */
  deferrals: readonly Deferral[] | null;
  /** Local days (the logger's file names) that have a cycle log. */
  loggedDays: ReadonlySet<string>;
  recordStartAt: Date | null;
}

export interface MetricValue {
  /** Raw count; null for lead_time or when unavailable. */
  count: number | null;
  completed: number;
  /** Count per completed task, or the median lead time in ms. */
  value: number | null;
}

/**
 * The cycle logger names its files by the machine's local day.
 *
 * @param at - Instant / 時刻
 * @returns YYYY-MM-DD in local time / ローカル日付
 */
export function localDayStamp(at: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

/**
 * Every local day the half-open period touches.
 *
 * @param from - Inclusive start / 開始
 * @param to - Exclusive end / 終了
 * @returns Day stamps, oldest first / 日付一覧
 */
export function localDaysBetween(from: Date, to: Date): string[] {
  const days: string[] = [];
  const day = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  while (day.getTime() < to.getTime()) {
    days.push(localDayStamp(day));
    day.setDate(day.getDate() + 1);
  }
  return days;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function countRows(metric: MetricId, rows: readonly ReportRow[]): number {
  if (metric.startsWith('bounce:')) {
    const group = metric.slice('bounce:'.length);
    const bounces = bounceRows(rows);
    return group === 'total'
      ? bounces.length
      : bounces.filter((r) => classifyBounce(r).group === group).length;
  }
  const matches: Partial<Record<MetricId, (r: ReportRow) => boolean>> = {
    timeout: (r) => r.cause === TIMEOUT_CAUSE,
    blocked: (r) => r.meta.taskStatusTo === 'blocked',
    conflict_stop: (r) =>
      r.cause === CONFLICT_FILED_CAUSE ||
      (PUBLISH_STOP_CAUSES.includes(r.cause) && CONFLICT_REASON.test(String(r.meta.reason ?? ''))),
    tests_not_run: (r) =>
      r.cause === 'verify_repair' &&
      String(r.meta.reason ?? '').startsWith('verify-claim tests-not-run'),
  };
  const match = matches[metric];
  return match ? new Set(rows.filter(match).map((r) => r.id)).size : 0;
}

function countDeferrals(from: Date, to: Date, input: MetricInput): number | null {
  if (!input.deferrals) return null;
  if (localDaysBetween(from, to).some((d) => !input.loggedDays.has(d))) return null;
  // The same candidate is refused on every tick, so one task counts once a day.
  const seen = new Set<string>();
  for (const d of input.deferrals) {
    if (d.at >= from && d.at < to) seen.add(`${d.taskId}:${localDayStamp(d.at)}`);
  }
  return seen.size;
}

/**
 * Measure one number over [from, to).
 *
 * @param metric - Number to count / 指標
 * @param from - Inclusive start / 開始
 * @param to - Exclusive end / 終了
 * @param input - Records / 記録
 * @returns Count, completed tasks and value; nulls when unavailable / 値
 */
export function measureMetric(
  metric: MetricId,
  from: Date,
  to: Date,
  input: MetricInput,
): MetricValue {
  if (!input.recordStartAt || input.recordStartAt > from) {
    return { count: null, completed: 0, value: null };
  }
  const rows = input.rows.filter((r) => r.createdAt >= from && r.createdAt < to);
  const completed = completedTaskCount(rows, from.getTime(), to.getTime());
  if (metric === 'lead_time') {
    const done = input.tasks.filter(
      (t) => t.completedAt && t.completedAt >= from && t.completedAt < to,
    );
    const times = done.flatMap((t) =>
      t.startedAt ? [t.completedAt!.getTime() - t.startedAt.getTime()] : [],
    );
    // NOTE: startedAt is often unset in real data (3 of 158 completions in early
    // December 2026); a median of the few that have it would not describe the period.
    return { count: null, completed, value: times.length === done.length ? median(times) : null };
  }
  const count =
    metric === 'parallel_deferred' ? countDeferrals(from, to, input) : countRows(metric, rows);
  return { count, completed, value: count !== null && completed > 0 ? count / completed : null };
}
