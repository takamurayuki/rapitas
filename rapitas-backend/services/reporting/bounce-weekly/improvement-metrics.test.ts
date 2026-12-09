/**
 * improvement-metrics.test
 *
 * How each target number is counted, when it is unavailable, and how tasks are
 * mapped to numbers by label or by the built-in list.
 */
import { describe, expect, test } from 'bun:test';
import { PAST_IMPROVEMENTS, resolveImprovements, type ReportTask } from './improvement-catalog';
import { localDayStamp, measureMetric, type MetricInput } from './improvement-metrics';
import type { ReportRow } from './weekly-bounce-table';

const FROM = new Date(2026, 10, 1);
const TO = new Date(2026, 10, 8);
const AT = new Date(2026, 10, 2, 12);
let nextId = 0;

const row = (cause: string, meta: Record<string, unknown> = {}, taskId = 1): ReportRow => ({
  id: ++nextId,
  taskId,
  cause,
  createdAt: AT,
  fromStatus: 'in_progress',
  toStatus: 'in_progress',
  meta,
});
const done = (taskId: number): ReportRow => ({
  ...row('phase_completed:verifier', {}, taskId),
  toStatus: 'completed',
});
const task = (id: number, over: Partial<ReportTask> = {}): ReportTask => ({
  id,
  title: `task ${id}`,
  labels: '[]',
  startedAt: null,
  completedAt: null,
  ...over,
});

function input(over: Partial<MetricInput> = {}): MetricInput {
  const days = new Set<string>();
  for (let d = 1; d <= 7; d++) days.add(localDayStamp(new Date(2026, 10, d)));
  return {
    rows: [],
    tasks: [],
    deferrals: [],
    loggedDays: days,
    recordStartAt: new Date(2026, 0, 1),
    ...over,
  };
}
const value = (metric: Parameters<typeof measureMetric>[0], over: Partial<MetricInput>) =>
  measureMetric(metric, FROM, TO, input(over));

describe('measureMetric', () => {
  test('divides a count by the completed tasks', () => {
    const rows = [row('wall_clock_timeout'), row('wall_clock_timeout'), done(5), done(6)];

    expect(value('timeout', { rows })).toEqual({ count: 2, completed: 2, value: 1 });
  });

  test('gives no per-completion value without a completion', () => {
    expect(value('timeout', { rows: [row('wall_clock_timeout')] })).toEqual({
      count: 1,
      completed: 0,
      value: null,
    });
  });

  test('counts stops, conflict stops and tests-not-run by their records', () => {
    const rows = [
      row('verify_pr_not_created', { taskStatusTo: 'blocked', reason: '検査に失敗' }),
      row('verify_pr_not_created', { reason: 'base(develop)とのマージ競合を自動解消できなかった' }),
      row('ci_repair_publish_failed', { reason: 'merge conflict', taskStatusTo: 'blocked' }),
      row('ci_repair_publish_failed', { reason: 'Command failed: git push' }),
      row('auto_merge_conflict_filed', { reason: 'filed conflict task #1' }),
      row('verify_repair', { reason: 'verify-claim tests-not-run: job x' }),
      done(5),
    ];

    expect(value('blocked', { rows }).count).toBe(2);
    expect(value('conflict_stop', { rows }).count).toBe(3);
    expect(value('tests_not_run', { rows }).count).toBe(1);
    expect(value('bounce:total', { rows }).count).toBe(1);
    expect(value('bounce:environment', { rows }).count).toBe(1);
    expect(value('bounce:spec', { rows }).count).toBe(0);
  });

  test('takes the median lead time of the tasks completed in the period', () => {
    const lead = (id: number, hours: number) =>
      task(id, { startedAt: AT, completedAt: new Date(AT.getTime() + hours * 3_600_000) });
    const tasks = [lead(1, 1), lead(2, 9), lead(3, 3)];

    expect(value('lead_time', { tasks }).value).toBe(3 * 3_600_000);
    expect(value('lead_time', { tasks: [lead(1, 1), lead(2, 3)] }).value).toBe(2 * 3_600_000);
    expect(value('lead_time', { tasks: [] }).value).toBeNull();
  });

  test('is unavailable when a completed task has no start time', () => {
    const tasks = [task(1, { startedAt: AT, completedAt: AT }), task(2, { completedAt: AT })];

    expect(value('lead_time', { tasks }).value).toBeNull();
  });

  test('counts a deferred task once per day', () => {
    const deferrals = [
      { taskId: 1, at: AT },
      { taskId: 1, at: AT },
      { taskId: 2, at: AT },
      { taskId: 1, at: new Date(2026, 10, 3) },
      { taskId: 1, at: TO },
    ];

    expect(value('parallel_deferred', { deferrals, rows: [done(5)] }).count).toBe(3);
  });

  test('is unavailable when a log day is missing or the log is unreadable', () => {
    const loggedDays = new Set([localDayStamp(AT)]);

    expect(value('parallel_deferred', { loggedDays }).count).toBeNull();
    expect(value('parallel_deferred', { deferrals: null }).count).toBeNull();
  });

  test('is unavailable before the record starts', () => {
    const recordStartAt = new Date(FROM.getTime() + 1);

    expect(value('timeout', { recordStartAt })).toEqual({ count: null, completed: 0, value: null });
    expect(value('timeout', { recordStartAt: null }).count).toBeNull();
  });
});

describe('resolveImprovements', () => {
  test('reads labels ignoring case and spaces', () => {
    const labels = JSON.stringify([' Improve:Timeout ', 'IMPROVE:bounce:spec', 'other']);

    const { targets, unset } = resolveImprovements([task(5000, { labels })]);

    expect(targets).toEqual([
      expect.objectContaining({ taskId: 5000, metrics: ['timeout', 'bounce:spec'] }),
    ]);
    expect(unset).toEqual([]);
  });

  test('lists unknown metric labels as unset', () => {
    const labelled = (id: number, label: string) => task(id, { labels: JSON.stringify([label]) });
    const tasks = [
      labelled(5001, 'improvement'),
      labelled(5002, 'improve:nothing'),
      labelled(5003, 'improve:ｔｉｍｅｏｕｔ'),
      labelled(5004, 'improve：timeout'),
      task(5005, { labels: 'not json' }),
    ];

    const { targets, unset } = resolveImprovements(tasks);

    expect(targets).toEqual([]);
    expect(unset.map((u) => u.taskId)).toEqual([5001, 5002, 5003, 5004]);
  });

  test('adds the built-in list to the labels without duplicates', () => {
    const labels = JSON.stringify(['improve:timeout', 'improve:blocked']);

    const { targets } = resolveImprovements([task(1803, { labels })]);

    expect(targets[0]!.metrics).toEqual(['timeout', 'blocked']);
  });

  test('holds the past tasks and the filed task-1819 measures', () => {
    const metrics = Object.fromEntries(PAST_IMPROVEMENTS.map((e) => [e.taskId, e.metrics]));

    expect(metrics).toEqual({
      1781: ['tests_not_run'],
      1803: ['timeout'],
      1805: ['lead_time'],
      1812: ['parallel_deferred'],
      1820: ['parallel_deferred'],
      1821: ['conflict_stop'],
      1825: ['bounce:implementation'],
      1826: ['bounce:implementation'],
    });
    expect(PAST_IMPROVEMENTS.filter((e) => e.source === '1819').map((e) => e.taskId)).toEqual([
      1781, 1825, 1826,
    ]);
  });
});
