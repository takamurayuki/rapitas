/**
 * weekly-bounce-table.test
 *
 * JST week boundaries and the counts, shares and differences of one week.
 */
import { describe, expect, test } from 'bun:test';
import { WEEK_MS, lastEndedWeek, parseWeekStart, weekKey, weekStartOf } from './week-window';
import { buildBounceTable, type ReportRow } from './weekly-bounce-table';

// Monday 2026-11-30 00:00 JST.
const WEEK = new Date('2026-11-29T15:00:00.000Z');
const OLD = new Date('2026-01-01T00:00:00.000Z');
let nextId = 0;

function row(at: Date, over: Partial<ReportRow> = {}): ReportRow {
  nextId += 1;
  return {
    id: nextId,
    taskId: 1,
    cause: 'verify_repair',
    createdAt: at,
    fromStatus: 'in_progress',
    toStatus: 'in_progress',
    meta: { reason: '差分レビュー不合格: x' },
    ...over,
  };
}
const inWeek = (weeksBack = 0, offsetMs = 1000) =>
  new Date(WEEK.getTime() - weeksBack * WEEK_MS + offsetMs);
const completion = (at: Date, taskId: number) =>
  row(at, {
    taskId,
    cause: 'auto_merged',
    fromStatus: 'completed',
    toStatus: 'completed',
    meta: {},
  });
const unknown = (at: Date, taskId = 7) => row(at, { taskId, meta: { reason: 'なぞ' } });

describe('week window', () => {
  test('computes JST weeks independent of local time', () => {
    expect(weekStartOf(new Date('2026-11-29T14:59:59.999Z')).toISOString()).toBe(
      '2026-11-22T15:00:00.000Z',
    );
    expect(weekStartOf(WEEK).toISOString()).toBe(WEEK.toISOString());
    expect(weekKey(WEEK)).toBe('2026-11-30');
    expect(parseWeekStart('2026-11-30')?.toISOString()).toBe(WEEK.toISOString());
  });

  test('accepts only a real Monday', () => {
    for (const bad of [
      '2026-12-01',
      '2026-11-31',
      '2026-13-07',
      '2026-1-5',
      '',
      'x',
      '２０２６-11-30',
    ]) {
      expect(parseWeekStart(bad)).toBeNull();
    }
  });

  test('the last ended week is the one before the current week', () => {
    expect(weekKey(lastEndedWeek(new Date('2026-12-06T15:00:00.000Z')))).toBe('2026-11-30');
    expect(weekKey(lastEndedWeek(new Date('2026-12-06T14:59:59.999Z')))).toBe('2026-11-23');
  });
});

describe('buildBounceTable', () => {
  test('counts groups, shares, both differences and bounces per completion', () => {
    const rows = [
      // this week: 3 implementation + 1 unclassified, 2 completed tasks
      row(inWeek()),
      row(inWeek()),
      row(inWeek()),
      unknown(inWeek()),
      completion(inWeek(), 10),
      completion(inWeek(), 11),
      completion(inWeek(), 11),
      // previous week: 1 implementation
      row(inWeek(1)),
      // two weeks back: 4, three back: 0, four back: 3
      ...[0, 1, 2, 3].map(() => row(inWeek(2))),
      ...[0, 1, 2].map(() => row(inWeek(4))),
    ];

    const table = buildBounceTable(rows, WEEK, OLD);

    expect(table.week).toBe('2026-11-30');
    expect(table.total).toBe(4);
    expect(table.completedTasks).toBe(2);
    expect(table.bouncesPerCompletion).toBe(2);
    expect(table.diffPreviousWeek).toBe(3);
    expect(table.averagedWeeks).toBe(4);
    expect(table.diffFourWeekAverage).toBe(2);
    const impl = table.groups.find((g) => g.group === 'implementation')!;
    expect(impl).toMatchObject({
      count: 3,
      share: 0.75,
      diffPreviousWeek: 2,
      diffFourWeekAverage: 1,
    });
    expect(table.unclassified).toEqual({
      count: 1,
      examples: [{ taskId: 7, transitionId: rows[3]!.id, text: 'なぞ' }],
    });
    expect(table.overridden).toEqual({ count: 0, transitions: [] });
  });

  test('returns null ratios for an empty week', () => {
    const table = buildBounceTable([], WEEK, null);

    expect(table.total).toBe(0);
    expect(table.bouncesPerCompletion).toBeNull();
    expect(table.diffPreviousWeek).toBeNull();
    expect(table.diffFourWeekAverage).toBeNull();
    expect(table.averagedWeeks).toBe(0);
    expect(table.groups.every((g) => g.count === 0 && g.share === null)).toBe(true);
    expect(table.followUps).toEqual({ passed: 0, stopped: 0, other: 0 });
  });

  test('puts Sunday 24:00 into the next week', () => {
    const rows = [
      row(new Date(WEEK.getTime() + WEEK_MS - 1)),
      row(new Date(WEEK.getTime() + WEEK_MS)),
    ];

    expect(buildBounceTable(rows, WEEK, OLD).total).toBe(1);
    expect(buildBounceTable([row(WEEK)], WEEK, OLD).total).toBe(1);
  });

  test('averages only the weeks the record fully covers', () => {
    const rows = [row(inWeek()), row(inWeek(1)), row(inWeek(1))];

    const oneWeek = buildBounceTable(rows, WEEK, new Date(WEEK.getTime() - WEEK_MS));
    const partial = buildBounceTable(rows, WEEK, new Date(WEEK.getTime() - WEEK_MS + 1));

    expect(oneWeek.averagedWeeks).toBe(1);
    expect(oneWeek.diffFourWeekAverage).toBe(-1);
    expect(partial.diffPreviousWeek).toBeNull();
    expect(partial.averagedWeeks).toBe(0);
  });

  test('keeps passed follow-ups apart and counts stopped ones', () => {
    const follow = (outcome: string) =>
      row(inWeek(), { cause: 'adversarial_review_follow_up', meta: { outcome } });

    const table = buildBounceTable(
      [follow('passed'), follow('passed'), follow('stopped')],
      WEEK,
      OLD,
    );

    expect(table.total).toBe(1);
    expect(table.followUps).toEqual({ passed: 2, stopped: 1, other: 0 });
  });

  test('reports how many rows the human override changed', () => {
    const overridden = row(inWeek(), {
      id: 29879,
      taskId: 1714,
      meta: { reason: 'verify-claim tests-not-run: job x has no passing, attributed test run' },
    });

    const table = buildBounceTable([overridden], WEEK, OLD);

    expect(table.overridden.count).toBe(1);
    expect(table.overridden.transitions[0]).toMatchObject({
      transitionId: 29879,
      taskId: 1714,
      ruleGroup: 'environment',
      group: 'unclassified',
    });
  });

  test('keeps at most three examples of 120 characters in time order', () => {
    const rows = [4, 3, 2, 1].map((n) =>
      row(inWeek(0, n * 1000), { meta: { reason: `${n}\n${'あ'.repeat(200)}` } }),
    );

    const { unclassified } = buildBounceTable(rows, WEEK, OLD);

    expect(unclassified.count).toBe(4);
    expect(unclassified.examples.map((e) => e.text[0])).toEqual(['1', '2', '3']);
    expect(unclassified.examples[0]!.text).toHaveLength(120);
  });

  test('counts a row read twice once', () => {
    const once = row(inWeek());

    expect(buildBounceTable([once, once], WEEK, OLD).total).toBe(1);
  });
});
