/**
 * improvement-effect.test
 *
 * Case table of the verdicts: the exact thresholds, measuring, overlapping
 * merges, missing values and merge-date fallback.
 */
import { describe, expect, test } from 'bun:test';
import { EFFECT_THRESHOLD, judgeImprovements, mergedAtOf } from './improvement-effect';
import type { ImprovementTarget, ReportTask } from './improvement-catalog';
import type { MetricInput } from './improvement-metrics';
import type { ReportRow } from './weekly-bounce-table';

const DAY = 86_400_000;
const MERGE = new Date('2026-11-10T00:00:00.000Z');
const AS_OF = new Date(MERGE.getTime() + 7 * DAY);
let nextId = 0;

const row = (cause: string, at: Date, taskId = 1, toStatus = 'in_progress'): ReportRow => ({
  id: ++nextId,
  taskId,
  cause,
  createdAt: at,
  fromStatus: 'in_progress',
  toStatus,
  meta: {},
});
const day = (n: number) => new Date(MERGE.getTime() + n * DAY);
const many = (n: number, cause: string, at: Date) =>
  Array.from({ length: n }, () => row(cause, at));
const completions = (n: number, at: Date) =>
  Array.from({ length: n }, (_, i) => row('done', at, 100 + i, 'completed'));
const task = (id: number, completedAt: Date | null = null): ReportTask => ({
  id,
  title: `task ${id}`,
  labels: '[]',
  startedAt: null,
  completedAt,
});
const target = (taskId: number): ImprovementTarget => ({
  taskId,
  title: `task ${taskId}`,
  metrics: ['timeout'],
  source: 'label',
});
const merged = (taskId: number, at: Date) => row('auto_merged', at, taskId, 'completed');

function input(rows: ReportRow[], tasks: ReportTask[] = [task(1), task(2)]): MetricInput {
  return {
    rows,
    tasks,
    deferrals: [],
    loggedDays: new Set(),
    recordStartAt: new Date('2026-01-01T00:00:00Z'),
  };
}

/** Timeouts and completions on each side of one merged task. */
function sides(before: [number, number], after: [number, number]): ReportRow[] {
  // NOTE: The merge row of task 1 is itself a completion inside the after window,
  // so the after side gets one completion fewer.
  return [
    ...many(before[0], 'wall_clock_timeout', day(-1)),
    ...completions(before[1], day(-1)),
    ...many(after[0], 'wall_clock_timeout', day(1)),
    ...completions(after[1] - 1, day(1)),
    merged(1, MERGE),
  ];
}
const judge = (rows: ReportRow[], asOf = AS_OF) =>
  judgeImprovements([target(1)], input(rows), asOf)[0]!;

describe('thresholds', () => {
  test('are the named initial values', () => {
    expect(EFFECT_THRESHOLD).toEqual({ ratioPercent: 20, countDifference: 2, windowDays: 7 });
  });

  test.each([
    ['10/10 -> 8/10', [10, 10], [8, 10], 'effective'],
    ['10/10 -> 12/10', [10, 10], [12, 10], 'worse'],
    ['0 -> 2', [0, 10], [2, 10], 'worse'],
    ['2 -> 0', [2, 10], [0, 10], 'effective'],
  ] as const)('counts the exact threshold as a change: %s', (_name, before, after, verdict) => {
    expect(judge(sides([...before], [...after])).verdict).toBe(verdict);
  });

  test.each([
    ['19.x percent', [100, 10], [81, 10]],
    ['one case difference', [2, 10], [1, 10]],
    ['0 -> 1', [0, 10], [1, 10]],
    ['0 -> 0', [0, 10], [0, 10]],
    ['same rate, more completions', [10, 10], [20, 20]],
  ] as const)('keeps below-threshold changes unchanged: %s', (_name, before, after) => {
    expect(judge(sides([...before], [...after])).verdict).toBe('no_change');
  });

  test('judges the direction by the value per completion', () => {
    const result = judge(sides([10, 10], [14, 28]));

    expect(result.verdict).toBe('effective');
    expect(result.before).toEqual({ count: 10, completed: 10, value: 1 });
    expect(result.after).toEqual({ count: 14, completed: 28, value: 0.5 });
    expect(result.delta).toBe(-0.5);
  });

  test('uses only the ratio for lead time', () => {
    const lead = (id: number, at: Date, ms: number): ReportTask => ({
      ...task(id, at),
      startedAt: new Date(at.getTime() - ms),
    });
    const tasks = [task(1), lead(10, day(-1), 1000), lead(11, day(1), 800)];
    const targets = [{ ...target(1), metrics: ['lead_time' as const] }];

    const [result] = judgeImprovements(targets, input([merged(1, MERGE)], tasks), AS_OF);

    expect(result!.verdict).toBe('effective');
    expect(result!.delta).toBe(-200);
  });
});

describe('measuring and overlapping merges', () => {
  test('is measuring one millisecond before seven days', () => {
    const rows = sides([10, 10], [0, 10]);

    const early = judge(rows, new Date(AS_OF.getTime() - 1));

    expect(early.verdict).toBe('measuring');
    expect(early.after).toBeNull();
    expect(early.before?.count).toBe(10);
    expect(judge(rows, AS_OF).verdict).toBe('effective');
  });

  const both = (other: Date, asOf = AS_OF) =>
    judgeImprovements(
      [target(1), target(2)],
      input([...sides([10, 10], [0, 10]), merged(2, other)]),
      asOf,
    );

  test('treats same-instant merges as confounders', () => {
    const [first, second] = both(MERGE);

    expect(first!.verdict).toBe('inseparable');
    expect(first!.confounders).toEqual([{ taskId: 2, title: 'task 2' }]);
    expect(second!.confounders).toEqual([{ taskId: 1, title: 'task 1' }]);
  });

  test('does not overlap a merge exactly seven days away', () => {
    expect(both(day(-7))[0]!.confounders).toEqual([]);
    expect(both(new Date(day(-7).getTime() + 1))[0]!.verdict).toBe('inseparable');
  });

  test('stays measuring and still names the overlapping task', () => {
    const [first] = both(day(1), day(3));

    expect(first!.verdict).toBe('measuring');
    expect(first!.confounders).toEqual([{ taskId: 2, title: 'task 2' }]);
  });

  test('ignores a merge after the as-of time', () => {
    const results = both(day(7.5), AS_OF);

    expect(results.map((r) => r.taskId)).toEqual([1]);
    expect(results[0]!.verdict).toBe('effective');
  });
});

describe('merge date and missing values', () => {
  test('takes the latest auto-merge row, else completedAt', () => {
    const rows = [merged(1, day(-2)), row('auto_merge_recovered', day(0), 1, 'completed')];

    expect(mergedAtOf(1, input(rows), AS_OF)).toEqual({ at: day(0), source: 'auto_merge' });
    expect(mergedAtOf(2, input([], [task(2, day(-3))]), AS_OF)).toEqual({
      at: day(-3),
      source: 'completed_at',
    });
    expect(mergedAtOf(2, input([], [task(2)]), AS_OF)).toBeNull();
  });

  test('marks a task without a merge date as unavailable', () => {
    const result = judge([]);

    expect(result.verdict).toBe('unavailable');
    expect(result.mergedAt).toBeNull();
  });

  test('is unavailable when a side has no completion', () => {
    const rows = [...many(5, 'wall_clock_timeout', day(-1)), merged(1, MERGE)];

    expect(judge(rows).verdict).toBe('unavailable');
  });
});
