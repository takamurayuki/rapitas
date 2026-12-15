/**
 * weekly-bounce-table
 *
 * Counts one week's bounces by group, with shares, the differences from the
 * previous week and the previous four weeks, and bounces per completed task.
 * Pure: not responsible for reading rows or storing the result.
 */
import { isCompletionTransition } from '../../self-improvement/completion-rows/completion-transition';
import { shadowedRows } from '../../self-improvement/review-viewpoints/rejection-pair';
import {
  BOUNCE_GROUPS,
  BOUNCE_GROUP_LABELS,
  FOLLOW_UP_CAUSE,
  HUMAN_OVERRIDDEN_TRANSITIONS,
  classifyBounce,
  isBounceRow,
  type BounceGroup,
  type Classification,
} from './bounce-group-rules';
import { WEEK_MS, weekKey } from './week-window';

const AVERAGE_WEEKS = 4;
const MAX_EXAMPLES = 3;
const EXAMPLE_CHARS = 120;

/** A transition with its metadata already parsed. */
export interface ReportRow {
  id: number;
  taskId: number;
  cause: string;
  createdAt: Date;
  fromStatus: string | null;
  toStatus: string | null;
  meta: Record<string, unknown>;
}

export interface GroupCount {
  group: BounceGroup;
  label: string;
  count: number;
  /** Share of the week's total; null when the week has no bounce. */
  share: number | null;
  diffPreviousWeek: number | null;
  diffFourWeekAverage: number | null;
}

export interface BounceTable {
  week: string;
  from: string;
  to: string;
  total: number;
  completedTasks: number;
  bouncesPerCompletion: number | null;
  diffPreviousWeek: number | null;
  diffFourWeekAverage: number | null;
  /** How many of the previous four weeks the record fully covers. */
  averagedWeeks: number;
  groups: GroupCount[];
  unclassified: {
    count: number;
    examples: Array<{ taskId: number; transitionId: number; text: string }>;
  };
  overridden: {
    count: number;
    transitions: Array<{
      transitionId: number;
      taskId: number;
      ruleGroup: BounceGroup;
      group: BounceGroup;
      source: string;
      reason: string;
    }>;
  };
  followUps: { passed: number; stopped: number; other: number };
}

/**
 * Number of distinct tasks that really completed inside the period.
 *
 * @param rows - Transitions / 遷移
 * @param from - Inclusive start / 開始
 * @param to - Exclusive end / 終了
 * @returns Completed task count / 完了タスク数
 */
export function completedTaskCount(rows: readonly ReportRow[], from: number, to: number): number {
  const ids = new Set<number>();
  for (const r of rows) {
    const at = r.createdAt.getTime();
    if (at >= from && at < to && isCompletionTransition(r)) ids.add(r.taskId);
  }
  return ids.size;
}

/**
 * Bounce rows once each, oldest first (ties by id).
 *
 * @param rows - Any transitions / 遷移
 * @returns The rows that count as bounces / 差し戻しの行
 */
export function bounceRows(rows: readonly ReportRow[]): ReportRow[] {
  const unique = [...new Map(rows.map((r) => [r.id, r])).values()]
    .filter((r) => isBounceRow(r.cause, r.meta))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id);
  // NOTE: shadowedRows only pairs adversarial_review_failed rows, which are not
  // in the base today; it keeps the count free of repeats if that cause is added.
  const shadowed = shadowedRows(unique);
  return unique.filter((r) => !shadowed.has(r.id));
}

type Classified = { row: ReportRow; verdict: Classification };

const exampleText = (meta: Record<string, unknown>): string => {
  const raw = [meta.reason, meta.instruction].find((v) => typeof v === 'string' && v);
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .slice(0, EXAMPLE_CHARS);
};

const countOf = (list: readonly Classified[], group?: BounceGroup): number =>
  group ? list.filter((c) => c.verdict.group === group).length : list.length;

/**
 * Build the table of one week.
 *
 * @param rows - Transitions covering the week and the four weeks before it / 対象と前4週の遷移
 * @param weekStart - Monday 00:00 JST / 週の開始時刻
 * @param recordStartAt - Oldest transition of the database, or null / 記録の開始時刻
 * @returns Counts and differences; differences are null without a full week to compare / 週の表
 */
export function buildBounceTable(
  rows: readonly ReportRow[],
  weekStart: Date,
  recordStartAt: Date | null,
): BounceTable {
  const start = weekStart.getTime();
  const classified = bounceRows(rows).map((row) => ({ row, verdict: classifyBounce(row) }));
  const weekAt = (back: number): Classified[] => {
    const from = start - back * WEEK_MS;
    return classified.filter((c) => {
      const at = c.row.createdAt.getTime();
      return at >= from && at < from + WEEK_MS;
    });
  };
  // A week the record only partly covers would read as a drop.
  const covered = Array.from({ length: AVERAGE_WEEKS }, (_, i) => i + 1).filter(
    (back) => recordStartAt !== null && recordStartAt.getTime() <= start - back * WEEK_MS,
  );

  const current = weekAt(0);
  const diffs = (group?: BounceGroup) => {
    const count = countOf(current, group);
    const average =
      covered.reduce((sum, back) => sum + countOf(weekAt(back), group), 0) / covered.length;
    return {
      diffPreviousWeek: covered.includes(1) ? count - countOf(weekAt(1), group) : null,
      diffFourWeekAverage: covered.length > 0 ? count - average : null,
    };
  };

  const completedTasks = completedTaskCount(rows, start, start + WEEK_MS);
  const unclassified = current.filter((c) => c.verdict.group === 'unclassified');
  const changed = current.filter((c) => c.verdict.group !== c.verdict.ruleGroup);
  const followUps = { passed: 0, stopped: 0, other: 0 };
  const seen = new Set<number>();
  for (const r of rows) {
    const at = r.createdAt.getTime();
    if (r.cause !== FOLLOW_UP_CAUSE || at < start || at >= start + WEEK_MS) continue;
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const outcome = r.meta.outcome;
    followUps[outcome === 'passed' || outcome === 'stopped' ? outcome : 'other'] += 1;
  }

  return {
    week: weekKey(weekStart),
    from: weekStart.toISOString(),
    to: new Date(start + WEEK_MS).toISOString(),
    total: current.length,
    completedTasks,
    bouncesPerCompletion: completedTasks > 0 ? current.length / completedTasks : null,
    ...diffs(),
    averagedWeeks: covered.length,
    groups: BOUNCE_GROUPS.map((group) => ({
      group,
      label: BOUNCE_GROUP_LABELS[group],
      count: countOf(current, group),
      share: current.length > 0 ? countOf(current, group) / current.length : null,
      ...diffs(group),
    })),
    unclassified: {
      count: unclassified.length,
      examples: unclassified.slice(0, MAX_EXAMPLES).map(({ row }) => ({
        taskId: row.taskId,
        transitionId: row.id,
        text: exampleText(row.meta),
      })),
    },
    overridden: {
      count: changed.length,
      transitions: changed.map(({ row, verdict }) => {
        const entry = HUMAN_OVERRIDDEN_TRANSITIONS.get(row.id)!;
        return {
          transitionId: row.id,
          taskId: row.taskId,
          ruleGroup: verdict.ruleGroup,
          group: verdict.group,
          source: entry.source,
          reason: entry.reason,
        };
      }),
    },
    followUps,
  };
}
