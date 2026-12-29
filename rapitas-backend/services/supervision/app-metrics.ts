/**
 * app-metrics
 *
 * Weekly app-wide metrics (companion, quality, the person's effort, learning,
 * use), counted from the database on every call. Not responsible for storing or
 * displaying them, or for running the knowledge comparison.
 */
import { WEEK_MS, weekKey, weekStartOf } from '../reporting/bounce-weekly/week-window';
import { computeGoalMetrics } from './app-metrics-goals';
import { computeOperationMetrics } from './app-metrics-operations';
import type { AppMetricsDb, AppMetricsResult, KnowledgeEffect } from './app-metrics-shared';

export interface AppMetricsInput {
  db: AppMetricsDb;
  /** Reads the newest stored knowledge-reuse comparison. */
  readKnowledge: () => Promise<{ latest: KnowledgeEffect | null }>;
  now: Date;
  /** Number of weeks including the current one, at least 1. */
  weeks: number;
}

/**
 * Count the metrics of the last N weeks in Japan time.
 *
 * @param input - Client, comparison reader, clock and range / 入力
 * @returns Weeks, oldest first / 古い順の週ごとの指標
 * @throws {Error} When a read fails; no partial result is returned / 読み取り失敗時
 */
export async function computeAppMetrics(input: AppMetricsInput): Promise<AppMetricsResult> {
  const current = weekStartOf(input.now).getTime();
  const windows = Array.from({ length: input.weeks }, (_, i) => {
    const start = current - (input.weeks - 1 - i) * WEEK_MS;
    return { start: new Date(start), end: new Date(start + WEEK_MS) };
  });
  const [goals, operations, { latest }] = await Promise.all([
    computeGoalMetrics(input.db, windows),
    computeOperationMetrics(input.db, windows),
    input.readKnowledge(),
  ]);
  // One figure for every week: the comparison is not kept per week.
  const knowledgeEffect = latest
    ? {
        effectSize: latest.effectSize,
        intervalOrPValue: latest.intervalOrPValue,
        pairedN: latest.pairedN,
      }
    : null;
  return {
    weeks: windows.map(({ start, end }, i) => ({
      weekStart: weekKey(start),
      weekEnd: end.toISOString(),
      metrics: { ...goals[i]!, ...operations[i]!, knowledgeEffect },
    })),
  };
}
