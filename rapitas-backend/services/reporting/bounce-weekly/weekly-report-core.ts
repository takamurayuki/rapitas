/**
 * weekly-report-core
 *
 * Assembles one week's report from already-read records. Shared by the live
 * service and the GET-only script, so both count the same way. Imports no
 * database: reading and storing are done elsewhere.
 */
import { resolveImprovements, type UnsetImprovement } from './improvement-catalog';
import { judgeImprovements, type ImprovementResult, type Verdict } from './improvement-effect';
import type { MetricInput } from './improvement-metrics';
import { WEEK_MS } from './week-window';
import { buildBounceTable, type BounceTable } from './weekly-bounce-table';

export const REPORT_NOTES: readonly string[] = [
  '判定の境界は初期値（実測で見直す）',
  '改善タスクの前後はマージ日時を基準にする（反映の時刻ではない）',
  '削除したタスクの記録は作り直しに含まれない',
];

export interface WeeklyReport {
  week: string;
  table: BounceTable;
  improvements: {
    byVerdict: Record<Verdict, ImprovementResult[]>;
    /** Improvement tasks whose target number is not set. */
    unset: UnsetImprovement[];
    /** Task 1819 measures no record can give. */
    unavailableMeasures: Array<{ taskId: number; measureName: string; reason: string }>;
  };
  notes: string[];
}

/**
 * Build the report of one week, judging improvements as of the week's end.
 *
 * @param weekStart - Monday 00:00 JST / 週の開始時刻
 * @param source - Records read for the week / 読み取った記録
 * @returns The report / 週次レポート
 */
export function buildWeeklyReport(weekStart: Date, source: MetricInput): WeeklyReport {
  const asOf = new Date(weekStart.getTime() + WEEK_MS);
  const table = buildBounceTable(source.rows, weekStart, source.recordStartAt);
  const { targets, unset } = resolveImprovements(source.tasks);
  const results = judgeImprovements(targets, source, asOf);
  const byVerdict: WeeklyReport['improvements']['byVerdict'] = {
    effective: [],
    no_change: [],
    worse: [],
    inseparable: [],
    measuring: [],
    unavailable: [],
  };
  for (const result of results) byVerdict[result.verdict].push(result);
  const judged = new Set(results.map((r) => r.taskId));

  return {
    week: table.week,
    table,
    improvements: {
      byVerdict,
      unset,
      unavailableMeasures: targets.flatMap((t) =>
        t.unavailableMeasure && judged.has(t.taskId)
          ? [{ taskId: t.taskId, measureName: t.measureName!, reason: t.unavailableMeasure }]
          : [],
      ),
    },
    notes: [...REPORT_NOTES],
  };
}
