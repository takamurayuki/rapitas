/**
 * weekly-report-service.test
 *
 * One stored report per week under double runs, rebuilds and deletions, and
 * nothing stored when reading fails.
 */
import { describe, expect, mock, test } from 'bun:test';
import type { ReportDeps } from './weekly-report-service';
import type { MetricInput } from './improvement-metrics';
import { weekKey } from './week-window';

// Every dependency is injected; the real client must not even be created.
mock.module('../../../config/database', () => ({ prisma: {} }));
const { generateWeeklyReport, getWeeklyReport, runBounceWeeklyJob } =
  await import('./weekly-report-service');

// Monday 2026-12-07 07:00 JST.
const NOW = new Date('2026-12-06T22:00:00.000Z');
const WEEK = new Date('2026-11-29T15:00:00.000Z');

const source = (bounces = 1): MetricInput => ({
  rows: Array.from({ length: bounces }, (_, i) => ({
    id: i + 1,
    taskId: 1,
    cause: 'verify_repair',
    createdAt: new Date(WEEK.getTime() + 1000),
    fromStatus: null,
    toStatus: 'in_progress',
    meta: {},
  })),
  tasks: [],
  deferrals: [],
  loggedDays: new Set(),
  recordStartAt: new Date('2026-01-01T00:00:00Z'),
});

function fakeStore() {
  const rows: Array<{ id: number; title: string; metadata: string }> = [];
  let nextId = 0;
  return {
    rows,
    store: {
      find: async (title: string) => rows.find((r) => r.title === title) ?? null,
      create: async (data: { title: string; message: string; metadata: string }) => {
        rows.push({ id: ++nextId, title: data.title, metadata: data.metadata });
      },
      update: async (id: number, data: { message: string; metadata: string }) => {
        const row = rows.find((r) => r.id === id);
        if (!row) throw new Error('record not found');
        row.metadata = data.metadata;
      },
    },
  };
}

function deps(over: Partial<ReportDeps> = {}) {
  const fake = fakeStore();
  let reads = 0;
  const weeks: string[] = [];
  const value: ReportDeps = {
    read: async (week) => {
      reads += 1;
      weeks.push(weekKey(week));
      return source(reads);
    },
    store: fake.store,
    now: () => NOW,
    ...over,
  };
  return { value, rows: fake.rows, weeks, reads: () => reads };
}

describe('runBounceWeeklyJob', () => {
  test('creates the week that just ended and does nothing the second time', async () => {
    const d = deps();

    expect(await runBounceWeeklyJob(d.value)).toBe(1);
    expect(await runBounceWeeklyJob(d.value)).toBe(0);

    expect(d.rows.map((r) => r.title)).toEqual(['差し戻し週次レポート 2026-11-30']);
    expect(d.weeks).toEqual(['2026-11-30']);
  });

  test('creates one row for concurrent runs', async () => {
    const d = deps();

    const results = await Promise.all([runBounceWeeklyJob(d.value), runBounceWeeklyJob(d.value)]);

    expect(results.sort()).toEqual([0, 1]);
    expect(d.rows).toHaveLength(1);
  });
});

describe('generateWeeklyReport', () => {
  test('overwrites the same row on rebuild, and concurrent rebuilds keep one', async () => {
    const d = deps();
    await runBounceWeeklyJob(d.value);

    await Promise.all([
      generateWeeklyReport(WEEK, { overwrite: true }, d.value),
      generateWeeklyReport(WEEK, { overwrite: true }, d.value),
    ]);

    expect(d.rows).toHaveLength(1);
    expect((await getWeeklyReport(WEEK, d.value))!.table.total).toBe(3);
  });

  test('creates the row again when it was deleted before the update', async () => {
    const fake = fakeStore();
    let lookups = 0;
    const d = deps({
      // The first lookup still sees the row; it is gone by the time of the update.
      store: {
        ...fake.store,
        find: async () => (lookups++ === 0 ? { id: 99, metadata: '{}' } : null),
      },
    });

    await generateWeeklyReport(WEEK, { overwrite: true }, d.value);

    expect(fake.rows).toHaveLength(1);
  });

  test('does not add a second row when the update fails on an existing one', async () => {
    const fake = fakeStore();
    const d = deps({
      store: {
        ...fake.store,
        update: async () => {
          throw new Error('locked');
        },
      },
    });
    await runBounceWeeklyJob(d.value);
    const broken = deps({ store: { ...d.value.store } });

    await expect(generateWeeklyReport(WEEK, { overwrite: true }, broken.value)).rejects.toThrow(
      'locked',
    );
    expect(fake.rows).toHaveLength(1);
  });

  test('does not store a report when reading fails, and the next run works', async () => {
    const fake = fakeStore();
    let fail = true;
    const d = deps({
      store: fake.store,
      read: async () => {
        if (fail) throw new Error('db down');
        return source();
      },
    });

    await expect(runBounceWeeklyJob(d.value)).rejects.toThrow('db down');
    expect(fake.rows).toHaveLength(0);

    fail = false;
    expect(await runBounceWeeklyJob(d.value)).toBe(1);
    expect(fake.rows).toHaveLength(1);
  });
});

describe('getWeeklyReport', () => {
  test('returns null for a week without a report or with a broken row', async () => {
    const d = deps();
    expect(await getWeeklyReport(WEEK, d.value)).toBeNull();

    d.rows.push({ id: 1, title: '差し戻し週次レポート 2026-11-30', metadata: '{broken' });

    expect(await getWeeklyReport(WEEK, d.value)).toBeNull();
    expect(await runBounceWeeklyJob(d.value)).toBe(1);
    expect(d.rows).toHaveLength(1);
  });
});
