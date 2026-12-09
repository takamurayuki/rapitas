/**
 * weekly-report-db.test
 *
 * What the reader asks the database for, and how missing cycle-log days reach
 * the numbers.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

type Where = Record<string, unknown>;
const transitionQueries: Where[] = [];
const taskQueries: Where[] = [];
let tasks: Array<Record<string, unknown>> = [];
let transitions: Array<Record<string, unknown>> = [];

mock.module('../../../config/database', () => ({
  prisma: {
    task: {
      findMany: async ({ where }: { where: Where }) => {
        taskQueries.push(where);
        return tasks;
      },
    },
    workflowTransition: {
      findMany: async ({ where }: { where: Where }) => {
        transitionQueries.push(where);
        return transitions;
      },
      findFirst: async () => ({ createdAt: new Date('2026-01-01T00:00:00Z') }),
    },
  },
}));

const { readReportSource } = await import('./weekly-report-db');
const { getCycleLogFilePath } = await import('../../observability/cycle-event-logger');
const { localDayStamp } = await import('./improvement-metrics');

const WEEK = new Date('2026-12-06T15:00:00.000Z');
const dataDir = mkdtempSync(join(tmpdir(), 'bounce-weekly-'));
const previousDataDir = process.env.RAPITAS_DATA_DIR;
process.env.RAPITAS_DATA_DIR = dataDir;

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  transitionQueries.length = 0;
  taskQueries.length = 0;
  tasks = [];
  transitions = [];
});

const task = (id: number, labels: string, completedAt: Date | null) => ({
  id,
  title: `t${id}`,
  labels,
  startedAt: null,
  completedAt,
});

function writeLog(day: Date, lines: object[]): void {
  const path = getCycleLogFilePath(localDayStamp(day));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n'));
}

describe('readReportSource', () => {
  test('reads the week and the four before it without relation filters', async () => {
    await readReportSource(WEEK);

    const ranged = transitionQueries.find((w) => w.createdAt)!;
    expect(ranged.createdAt).toEqual({
      gte: new Date('2026-11-08T15:00:00.000Z'),
      lt: new Date('2026-12-13T15:00:00.000Z'),
    });
    const text = JSON.stringify(ranged.OR);
    expect(text).toContain('verify_repair');
    expect(text).toContain('"toStatus":"completed"');
    expect(text).toContain('\\"taskStatusTo\\":\\"blocked\\"');
    expect(JSON.stringify(transitionQueries)).not.toContain('"task":');
  });

  test('reaches back to seven days before an older improvement merge', async () => {
    tasks = [task(1803, '[]', new Date('2026-10-20T00:00:00.000Z'))];

    await readReportSource(WEEK);

    const ranged = transitionQueries.find((w) => w.createdAt)!;
    expect((ranged.createdAt as { gte: Date }).gte).toEqual(new Date('2026-10-13T00:00:00.000Z'));
  });

  test('parses metadata and keeps a row read twice once', async () => {
    transitions = [
      {
        id: 5,
        taskId: 1,
        cause: 'auto_merged',
        createdAt: new Date('2026-12-08T00:00:00Z'),
        fromStatus: 'completed',
        toStatus: 'completed',
        metadata: '{"a":1}',
      },
    ];
    tasks = [task(1803, '[]', null)];

    const source = await readReportSource(WEEK);

    expect(source.rows).toHaveLength(1);
    expect(source.rows[0]!.meta).toEqual({ a: 1 });
    expect(source.recordStartAt).toEqual(new Date('2026-01-01T00:00:00Z'));
  });

  test('reads parallel refusals and reports which days have a log', async () => {
    const merged = new Date('2026-12-01T03:00:00.000Z');
    const logged = new Date('2026-12-02T03:00:00.000Z');
    tasks = [task(1812, '[]', merged)];
    writeLog(logged, [
      { t: logged.toISOString(), evt: 'task.deferred', cause: 'parallel_rejected', task: 9 },
      { t: logged.toISOString(), evt: 'task.deferred', cause: 'cpu', task: 9 },
    ]);

    const source = await readReportSource(WEEK);

    expect(source.deferrals).toEqual([{ taskId: 9, at: logged }]);
    expect([...source.loggedDays]).toEqual([localDayStamp(logged)]);
  });

  test('skips the cycle log when no task aims at refusals', async () => {
    const source = await readReportSource(WEEK);

    expect(source.deferrals).toEqual([]);
    expect(source.loggedDays.size).toBe(0);
  });

  test('looks for labelled improvement tasks as well as the built-in ones', async () => {
    await readReportSource(WEEK);

    const text = JSON.stringify(taskQueries);
    expect(text).toContain('"contains":"improve"');
    expect(text).toContain('1803');
  });
});
