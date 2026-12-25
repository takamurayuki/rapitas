/**
 * goal-study-time.routes.test
 *
 * studyTime on GET /goals/:id/study-summary: which pomodoros are counted and
 * where the last-7-days window ends. The Prisma stand-in evaluates `where`, so a
 * filter dropped from the query changes the minutes.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';

interface Pomodoro {
  type: string;
  status: string;
  duration: number;
  completedAt: Date | null;
  task: { projectId: number | null } | null;
}

let pomodoros: Pomodoro[] = [];

type Where = Record<string, unknown>;

function matches(row: object, where: Where): boolean {
  return Object.entries(where).every(([key, wanted]) => {
    const value = (row as Where)[key];
    if (wanted === null || typeof wanted !== 'object') return value === wanted;
    if ('not' in wanted) return value !== (wanted as { not: unknown }).not;
    return !!value && matches(value as object, wanted as Where);
  });
}

const fakePrisma = {
  project: { findUnique: async () => ({ id: 1, workspaceId: null }) },
  goalStudyConfig: { findUnique: async () => null },
  goalStudyResult: { findMany: async () => [] },
  pomodoroSession: {
    findMany: async ({ where }: { where: Where }) => pomodoros.filter((p) => matches(p, where)),
  },
};

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: fakePrisma,
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));

const { organizationDomainRoutes } = await import('.');
const { createGoalStudyRouter } = await import('./goal-study-router');

const NOW = new Date('2026-12-20T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

const session = (over: Partial<Pomodoro> = {}): Pomodoro => ({
  type: 'work',
  status: 'completed',
  duration: 1500,
  completedAt: ago(1),
  task: { projectId: 1 },
  ...over,
});

interface StudyTime {
  last7DaysMinutes: number;
  totalMinutes: number;
}

async function read(app: { handle: (r: Request) => Promise<Response> }): Promise<StudyTime> {
  const res = await app.handle(new Request('http://localhost/goals/1/study-summary'));
  expect(res.status).toBe(200);
  return ((await res.json()) as { studyTime: StudyTime }).studyTime;
}

const studyTime = () =>
  read(new Elysia().use(createGoalStudyRouter(fakePrisma as never, () => NOW)));
const minutes = (last7DaysMinutes: number, totalMinutes: number) => ({
  last7DaysMinutes,
  totalMinutes,
});

beforeEach(() => {
  pomodoros = [];
});

describe('study summary studyTime', () => {
  test('場面1: 2日前の完了した作業は両方に入る', async () => {
    pomodoros = [session({ completedAt: ago(2) })];
    expect(await studyTime()).toEqual(minutes(25, 25));
  });

  test('場面2: 8日前の完了は合計だけに入る', async () => {
    pomodoros = [session({ completedAt: ago(8) })];
    expect(await studyTime()).toEqual(minutes(0, 25));
  });

  test('場面3: 秒を合計してから切り捨てる', async () => {
    pomodoros = [session(), session({ duration: 1499 })];
    expect(await studyTime()).toEqual(minutes(49, 49));
  });

  test('場面4: 未完了の状態は数えない', async () => {
    // A cancelled session carries completedAt too (pomodoro-service cancel).
    pomodoros = ['active', 'paused', 'cancelled'].map((status) => session({ status }));
    expect(await studyTime()).toEqual(minutes(0, 0));
  });

  test('場面5: 休憩は数えない', async () => {
    pomodoros = [session({ type: 'break', duration: 300 })];
    expect(await studyTime()).toEqual(minutes(0, 0));
  });

  test('場面6: タスクなしと別のゴールは数えない', async () => {
    pomodoros = [session({ task: null }), session({ task: { projectId: 2 } })];
    expect(await studyTime()).toEqual(minutes(0, 0));
  });

  test('場面7: 1件も無ければ 0 / 0', async () => {
    expect(await studyTime()).toEqual(minutes(0, 0));
  });

  test('completedAt が無いものは数えない', async () => {
    pomodoros = [session({ completedAt: null })];
    expect(await studyTime()).toEqual(minutes(0, 0));
  });

  test('ちょうど7日前は直近に含めない', async () => {
    pomodoros = [session({ completedAt: ago(7) })];
    expect(await studyTime()).toEqual(minutes(0, 25));
    pomodoros = [session({ completedAt: new Date(ago(7).getTime() + 1) })];
    expect(await studyTime()).toEqual(minutes(25, 25));
  });

  test('直近は now 以下に限る', async () => {
    pomodoros = [session({ completedAt: NOW })];
    expect(await studyTime()).toEqual(minutes(25, 25));
    pomodoros = [session({ completedAt: new Date(NOW.getTime() + 1) })];
    expect(await studyTime()).toEqual(minutes(0, 25));
  });

  test('本番の入口の応答に studyTime が出る', async () => {
    // The production router uses the real clock.
    pomodoros = [session({ completedAt: new Date(Date.now() - DAY_MS) })];
    expect(await read(new Elysia().use(organizationDomainRoutes))).toEqual(minutes(25, 25));
  });
});
