/**
 * supervision-bounce-weekly-handler.test
 *
 * Through the mounted router: POST builds weeks with the real reader over an
 * in-memory database, GET returns the stored values, bad input is rejected.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Row = Record<string, unknown> & { id: number };
type Where = Record<string, unknown>;

let tasks: Row[] = [];
let transitions: Row[] = [];
let notifications: Row[] = [];
let failReads = false;

/** The subset of Prisma's where the reader and the store use. */
function matches(row: Row, where: Where = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Where[]).some((w) => matches(row, w));
    const value = row[key];
    if (cond === null || typeof cond !== 'object') return value === cond;
    const c = cond as { in?: unknown[]; contains?: string; gte?: Date; lt?: Date };
    if (c.in) return c.in.includes(value);
    if (c.contains !== undefined) return String(value ?? '').includes(c.contains);
    const at = value as Date | null;
    return !!at && (!c.gte || at >= c.gte) && (!c.lt || at < c.lt);
  });
}

mock.module('../../../config/database', () => ({
  prisma: {
    task: {
      findMany: async ({ where }: { where: Where }) => tasks.filter((t) => matches(t, where)),
    },
    workflowTransition: {
      findMany: async ({ where }: { where: Where }) => {
        if (failReads) throw new Error('db down');
        return transitions.filter((t) => matches(t, where));
      },
      findFirst: async () =>
        [...transitions].sort((a, b) => +(a.createdAt as Date) - +(b.createdAt as Date))[0] ?? null,
    },
    notification: {
      findFirst: async ({ where }: { where: Where }) =>
        notifications.find((n) => matches(n, where)) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        notifications.push({ id: notifications.length + 1, ...data });
      },
      update: async ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
        Object.assign(notifications.find((n) => matches(n, where))!, data);
      },
    },
  },
}));

const { supervisionRouter } = await import('./supervision-router');

const BASE = 'http://localhost/agents/supervision/bounce-weekly';
const get = (query = '') => supervisionRouter.handle(new Request(`${BASE}${query}`));
const post = (body: unknown) =>
  supervisionRouter.handle(
    new Request(BASE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

let nextId = 0;
const add = (at: string, cause: string, taskId: number, over: Record<string, unknown> = {}) =>
  transitions.push({
    id: ++nextId,
    taskId,
    cause,
    createdAt: new Date(at),
    fromStatus: 'in_progress',
    toStatus: 'in_progress',
    metadata: '{}',
    ...over,
  });
const done = { fromStatus: 'completed', toStatus: 'completed' };
const bounce = (at: string, reason: string) =>
  add(at, 'verify_repair', 1, { metadata: JSON.stringify({ reason }) });

beforeEach(() => {
  notifications = [];
  transitions = [];
  failReads = false;
  nextId = 0;
  tasks = [
    {
      id: 5000,
      title: '時間切れを減らす',
      labels: '["improve:timeout"]',
      startedAt: null,
      completedAt: new Date('2026-11-17T00:00:00Z'),
    },
    { id: 5001, title: '数字なし', labels: '["improvement"]', startedAt: null, completedAt: null },
  ];
  // Record start well before every compared window.
  add('2026-09-01T00:00:00Z', 'created', 1);
  // Week of 11-23: one bounce. Week of 11-30: three implementation, one unknown.
  bounce('2026-11-24T00:00:00Z', '差分レビュー不合格: a');
  bounce('2026-12-01T00:00:00Z', '差分レビュー不合格: b');
  bounce('2026-12-01T00:00:01Z', '差分レビュー不合格: c');
  bounce('2026-12-01T00:00:02Z', '差分レビュー不合格: d');
  bounce('2026-12-01T00:00:03Z', 'なぞの理由');
  add('2026-12-02T00:00:00Z', 'auto_merged', 10, done);
  add('2026-12-02T00:00:00Z', 'auto_merged', 11, done);
  // Task 5000 merged on 11-17: four timeouts before, one after.
  add('2026-11-17T00:00:00Z', 'auto_merged', 5000, done);
  for (let i = 0; i < 4; i++) add('2026-11-12T00:00:00Z', 'wall_clock_timeout', 1);
  add('2026-11-18T00:00:00Z', 'wall_clock_timeout', 1);
  add('2026-11-12T00:00:00Z', 'auto_merged', 20, done);
});

describe('bounce-weekly routes', () => {
  test('GET returns group counts and deltas', async () => {
    await post({ from: '2026-11-30' });

    const res = await get('?week=2026-11-30');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.table).toMatchObject({
      week: '2026-11-30',
      total: 4,
      completedTasks: 2,
      bouncesPerCompletion: 2,
      diffPreviousWeek: 3,
      diffFourWeekAverage: 3.75,
    });
    expect(body.table.groups.find((g: { group: string }) => g.group === 'implementation')).toEqual({
      group: 'implementation',
      label: '実装の欠陥',
      count: 3,
      share: 0.75,
      diffPreviousWeek: 2,
      diffFourWeekAverage: 2.75,
    });
    expect(body.table.unclassified.count).toBe(1);
    expect(body.table.unclassified.examples[0].text).toBe('なぞの理由');
    expect(body.table.overridden.count).toBe(0);
  });

  test('POST then GET returns improvement verdicts', async () => {
    const posted = await post({ from: '2026-11-23', to: '2026-11-30' });

    expect(await posted.json()).toEqual({ rebuilt: ['2026-11-23', '2026-11-30'] });
    const body = await (await get('?week=2026-11-30')).json();
    const [result] = body.improvements.byVerdict.effective;
    expect(result).toMatchObject({
      taskId: 5000,
      metric: 'timeout',
      mergedAtSource: 'auto_merge',
      before: { count: 4, completed: 1 },
      after: { count: 1, completed: 1 },
    });
    expect(body.improvements.unset.map((u: { taskId: number }) => u.taskId)).toEqual([5001]);
    expect(body.notes).toContain('判定の境界は初期値（実測で見直す）');
  });

  test('rebuild reads rows through the default reader and keeps one row per week', async () => {
    await post({ from: '2026-11-30' });
    bounce('2026-12-03T00:00:00Z', '差分レビュー不合格: late');
    await post({ from: '2026-11-30' });

    expect(notifications).toHaveLength(1);
    expect((await (await get('?week=2026-11-30')).json()).table.total).toBe(5);
  });

  test('GET answers 404 before the week is built', async () => {
    expect((await get('?week=2026-11-30')).status).toBe(404);
  });

  test.each(['2026-12-01', '2999-01-07', 'abc', ''])('GET rejects week=%s', async (week) => {
    expect((await get(`?week=${week}`)).status).toBe(400);
  });

  test.each([
    [{}],
    [null],
    [{ from: '2026-12-01' }],
    [{ from: '2026-11-30', to: '2026-11-23' }],
    [{ from: '2999-01-07' }],
    [{ from: '2026-08-31', to: '2026-11-23' }],
    [{ from: '2026-11-30', to: 5 }],
  ])('POST rejects %j and stores nothing', async (body) => {
    expect((await post(body)).status).toBe(400);
    expect(notifications).toHaveLength(0);
  });

  test('POST accepts exactly twelve weeks', async () => {
    const res = await post({ from: '2026-09-07', to: '2026-11-23' });

    expect(res.status).toBe(200);
    expect(notifications).toHaveLength(12);
  });

  test('a failed read is a 500 and stores nothing', async () => {
    failReads = true;

    expect((await post({ from: '2026-11-30' })).status).toBe(500);
    expect(notifications).toHaveLength(0);
  });
});
