/**
 * improvement-effect
 *
 * Compares each improvement task's number in the seven days before and after
 * its merge and gives a verdict as of a fixed instant. Every number here is
 * "lower is better". Pure: not responsible for reading or display.
 */
import type { ImprovementTarget, MetricId } from './improvement-catalog';
import { measureMetric, type MetricInput, type MetricValue } from './improvement-metrics';
import { DAY_MS } from './week-window';

/** Initial values without measured support; revisit with real data. */
export const EFFECT_THRESHOLD = {
  ratioPercent: 20,
  countDifference: 2,
  windowDays: 7,
} as const;

const WINDOW_MS = EFFECT_THRESHOLD.windowDays * DAY_MS;
export const AUTO_MERGE_CAUSES: readonly string[] = ['auto_merged', 'auto_merge_recovered'];

export type Verdict =
  | 'effective'
  | 'no_change'
  | 'worse'
  | 'inseparable'
  | 'measuring'
  | 'unavailable';

export interface MergeDate {
  at: Date;
  source: 'auto_merge' | 'completed_at';
}

export interface ImprovementResult {
  taskId: number;
  title: string;
  metric: MetricId;
  source: ImprovementTarget['source'];
  measureName?: string;
  mergedAt: string | null;
  mergedAtSource: MergeDate['source'] | null;
  before: MetricValue | null;
  after: MetricValue | null;
  /** after.value - before.value; negative is an improvement. */
  delta: number | null;
  direction: 'down' | 'up' | 'same' | null;
  verdict: Verdict;
  /** Other tasks aiming at the same number inside the compared period. */
  confounders: Array<{ taskId: number; title: string }>;
}

/**
 * When a task was merged: the latest auto-merge record, else completedAt.
 *
 * @param taskId - Task / タスク
 * @param input - Records / 記録
 * @param asOf - Records after this are not known yet / 基準時刻
 * @returns Merge date and where it came from, or null / マージ日時
 */
export function mergedAtOf(taskId: number, input: MetricInput, asOf: Date): MergeDate | null {
  const merges = input.rows
    .filter((r) => r.taskId === taskId && AUTO_MERGE_CAUSES.includes(r.cause))
    .map((r) => r.createdAt.getTime())
    .filter((at) => at <= asOf.getTime());
  if (merges.length > 0) return { at: new Date(Math.max(...merges)), source: 'auto_merge' };
  const completedAt = input.tasks.find((t) => t.id === taskId)?.completedAt;
  return completedAt && completedAt <= asOf ? { at: completedAt, source: 'completed_at' } : null;
}

function judgeChange(before: MetricValue, after: MetricValue): Verdict {
  if (before.value === null || after.value === null) return 'unavailable';
  // NOTE: Compared by cross-multiplication: 10/10 -> 8/10 is 0.19999… in floats.
  let change: number;
  let base: number;
  if (before.count === null || after.count === null) {
    change = after.value - before.value;
    base = before.value;
  } else {
    if (Math.abs(after.count - before.count) < EFFECT_THRESHOLD.countDifference) {
      return 'no_change';
    }
    change = after.count * before.completed - before.count * after.completed;
    base = before.count * after.completed;
  }
  if (change === 0 || Math.abs(change) * 100 < EFFECT_THRESHOLD.ratioPercent * base) {
    return 'no_change';
  }
  return change < 0 ? 'effective' : 'worse';
}

/**
 * Judge every merged target as of an instant. Tasks merged later are left out,
 * so rebuilding a past week gives the same verdicts.
 *
 * @param targets - Improvement tasks / 改善タスク
 * @param input - Records / 記録
 * @param asOf - End of the reported week / 基準時刻
 * @returns One result per task and number / 判定の一覧
 */
export function judgeImprovements(
  targets: readonly ImprovementTarget[],
  input: MetricInput,
  asOf: Date,
): ImprovementResult[] {
  const known = targets.flatMap((target) => {
    const merge = mergedAtOf(target.taskId, input, asOf);
    const completedAt = input.tasks.find((t) => t.id === target.taskId)?.completedAt;
    // Merged or completed only after the as-of time: not part of this week.
    const later =
      (completedAt && completedAt > asOf) ||
      input.rows.some((r) => r.taskId === target.taskId && AUTO_MERGE_CAUSES.includes(r.cause));
    return !merge && later ? [] : [{ target, merge }];
  });

  return known.flatMap(({ target, merge }) =>
    target.metrics.map((metric): ImprovementResult => {
      const base = {
        taskId: target.taskId,
        title: target.title,
        metric,
        source: target.source,
        measureName: target.measureName,
        mergedAt: merge?.at.toISOString() ?? null,
        mergedAtSource: merge?.source ?? null,
      };
      const empty = { before: null, after: null, delta: null, direction: null };
      if (!merge) return { ...base, ...empty, verdict: 'unavailable', confounders: [] };

      const at = merge.at.getTime();
      const confounders = known
        .filter(
          (o) =>
            o.target.taskId !== target.taskId &&
            o.target.metrics.includes(metric) &&
            o.merge !== null &&
            Math.abs(o.merge.at.getTime() - at) < WINDOW_MS,
        )
        .map((o) => ({ taskId: o.target.taskId, title: o.target.title }));
      const before = measureMetric(metric, new Date(at - WINDOW_MS), merge.at, input);
      if (asOf.getTime() - at < WINDOW_MS) {
        return { ...base, ...empty, before, verdict: 'measuring', confounders };
      }
      const after = measureMetric(metric, merge.at, new Date(at + WINDOW_MS), input);
      const delta =
        before.value !== null && after.value !== null ? after.value - before.value : null;
      return {
        ...base,
        before,
        after,
        delta,
        direction: delta === null ? null : delta < 0 ? 'down' : delta > 0 ? 'up' : 'same',
        verdict: confounders.length > 0 ? 'inseparable' : judgeChange(before, after),
        confounders,
      };
    }),
  );
}
