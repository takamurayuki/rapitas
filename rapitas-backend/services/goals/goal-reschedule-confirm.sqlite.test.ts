/**
 * goal-reschedule-confirm.sqlite.test
 *
 * Weekly review → draft → confirm through the real routes against a real SQLite
 * database (scene 3 of task 2251 and every refusal).
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Elysia } from 'elysia';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-reschedule-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
const createLogger = () => ({ info() {}, warn() {}, error() {}, debug() {} });
const synced: number[] = [];
let syncFails = false;
const broadcast: number[] = [];
mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
}));
mock.module('../../config/logger', () => ({ createLogger, logger: createLogger() }));
mock.module('../scheduling/task-calendar-sync', () => ({
  syncTaskToCalendar: async (taskId: number) => {
    if (syncFails) throw new Error('calendar down');
    synced.push(taskId);
  },
  syncCalendarToTask: async () => {},
}));
mock.module('../communication/realtime-service', () => ({
  realtimeService: {
    sendTaskUpdate: (taskId: number) => broadcast.push(taskId),
    broadcast: () => {},
    broadcastAll: () => {},
  },
}));

const { errorHandler } = await import('../../middleware/error-handler');
const { default: routes } = await import('../../routes/organization/goal-reschedule.routes');
const { confirmDraft } = await import('./goal-reschedule-confirm');
const { sendGoalWeeklyReviews } = await import('./goal-weekly-review');

const app = new Elysia().use(errorHandler).use(routes);
const NOW = new Date('2026-12-18T10:00:00+09:00');
const at = (day: number) => new Date(2026, 11, day);

const call = (path: string, method = 'GET', source: string | null = 'ui') =>
  app.handle(
    new Request(`http://localhost/goals${path}`, {
      method,
      headers: source ? { 'x-rapitas-source': source } : {},
    }),
  );
const draftOf = async (goalId: number) =>
  (await (await call(`/${goalId}/reschedule`)).json()).draft;
const confirm = (goalId: number, draftId: number, source: string | null = 'ui') =>
  call(`/${goalId}/reschedule/${draftId}/confirm`, 'POST', source);
const dueOf = async (id: number) => (await db.task.findUniqueOrThrow({ where: { id } })).dueDate;

async function seed() {
  const goal = await db.project.create({ data: { name: '試験に合格', workspaceId: null } });
  const make = (title: string, dueDate: Date | null) =>
    db.task.create({ data: { title, projectId: goal.id, dueDate } });
  const first = await make('過去問', at(10));
  const second = await make('復習', at(11));
  await sendGoalWeeklyReviews(NOW, { db });
  const draft = await draftOf(goal.id);
  return { goal, first, second, draft };
}

beforeEach(async () => {
  setSystemTime(NOW);
  synced.length = 0;
  broadcast.length = 0;
  syncFails = false;
  await db.activityLog.deleteMany();
  await db.notification.deleteMany();
  await db.task.deleteMany();
  await db.project.deleteMany();
});
afterEach(() => setSystemTime());
afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

describe('reschedule draft and confirm', () => {
  test('場面3: 窓口で確定すると案のとおりになる', async () => {
    const { goal, first, second, draft } = await seed();
    // The review alone changed nothing.
    expect(await dueOf(first.id)).toEqual(at(10));
    expect(draft).toMatchObject({ overdueCount: 2, completedCount: 0, endIsNew: true });
    for (const [taskId, action] of [
      [first.id, 'goal_task_due_eve_notified'],
      [first.id, 'goal_task_due_today_notified'],
      [first.id, 'other_action'],
    ] as const) {
      await db.activityLog.create({ data: { taskId, projectId: goal.id, action } });
    }

    const res = await confirm(goal.id, draft.id);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ applied: 2 });
    expect(await dueOf(first.id)).toEqual(at(18));
    expect(await dueOf(second.id)).toEqual(at(19));
    const left = await db.activityLog.findMany({ where: { taskId: first.id } });
    expect(left.map((r) => r.action)).toEqual(['other_action']);
    const applied = await db.activityLog.findFirstOrThrow({
      where: { action: 'goal_reschedule_applied' },
    });
    expect(JSON.parse(applied.metadata ?? '{}')).toEqual({
      draftId: draft.id,
      changes: draft.changes,
    });
    expect(synced).toEqual([first.id, second.id]);
    expect(broadcast).toEqual([first.id, second.id]);
    expect(await draftOf(goal.id)).toBeNull();
    const again = await confirm(goal.id, draft.id);
    expect((await again.json()).code).toBe('reschedule_already_applied');
  });

  test('stores the goal workspace on the weekly record and the applied record', async () => {
    const goal = await db.project.create({ data: { name: 'g', workspaceId: 5 } });
    await db.task.create({ data: { title: 't', projectId: goal.id, dueDate: at(1) } });
    await sendGoalWeeklyReviews(NOW, { db });
    const draft = await draftOf(goal.id);
    await confirm(goal.id, draft.id);
    const rows = await db.activityLog.findMany({ where: { projectId: goal.id } });
    expect(rows.map((r) => r.workspaceId)).toEqual([5, 5]);
  });

  test('the real store records one review per goal and week', async () => {
    const { goal } = await seed();
    await sendGoalWeeklyReviews(NOW, { db });
    expect(await db.activityLog.count({ where: { projectId: goal.id } })).toBe(1);
    expect(await db.notification.count({ where: { type: 'goal_weekly_review' } })).toBe(1);
  });

  test('画面以外の確定は403', async () => {
    const { goal, first, draft } = await seed();
    for (const source of [null, 'operator', 'constructor']) {
      const res = await confirm(goal.id, draft.id, source);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('reschedule_requires_user');
    }
    expect((await confirm(999, 999, null)).status).toBe(403);
    expect(await dueOf(first.id)).toEqual(at(10));
  });

  test('他のゴールの案は使えない', async () => {
    const { first, draft } = await seed();
    const other = await db.project.create({ data: { name: 'other' } });
    const res = await confirm(other.id, draft.id);
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe('reschedule_not_found');
    expect((await confirm(999, draft.id)).status).toBe(404);
    expect(await dueOf(first.id)).toEqual(at(10));
  });

  test.each([
    ['前の週', new Date('2026-12-25T10:00:00+09:00')],
    ['新しい期限が過去', new Date('2026-12-19T10:00:00+09:00')],
  ])('期限切れの案は拒否する (%s)', async (_name, later) => {
    const { goal, first, draft } = await seed();
    setSystemTime(later);
    expect(await draftOf(goal.id)).toBeNull();
    const res = await confirm(goal.id, draft.id);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('reschedule_expired');
    expect(await dueOf(first.id)).toEqual(at(10));
  });

  test.each([
    ['期限', { dueDate: at(25) }],
    ['完了', { status: 'done' }],
    ['エージェント実行', { agentExecutable: true }],
  ])('2件目が変わっていたら1件目も変わらない (%s)', async (_name, data) => {
    const { goal, first, second, draft } = await seed();
    await db.task.update({ where: { id: second.id }, data });
    const res = await confirm(goal.id, draft.id);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('reschedule_tasks_changed');
    expect(body.error).toContain('復習');
    expect(await dueOf(first.id)).toEqual(at(10));
    expect(synced).toEqual([]);
  });

  test('rolls everything back when a task changes between the check and the write', async () => {
    const { goal, first, second, draft } = await seed();
    const racing = new Proxy(db, {
      get(target, key) {
        if (key !== '$transaction') return Reflect.get(target, key);
        return (run: (tx: unknown) => Promise<unknown>) =>
          target.$transaction((tx) =>
            run({
              activityLog: tx.activityLog,
              task: {
                updateMany: tx.task.updateMany.bind(tx.task),
                findMany: async (args: Parameters<typeof tx.task.findMany>[0]) => {
                  const rows = await tx.task.findMany(args);
                  await tx.task.update({ where: { id: second.id }, data: { dueDate: at(28) } });
                  return rows;
                },
              },
            }),
          );
      },
    });
    await expect(confirmDraft(goal.id, draft.id, NOW, racing)).rejects.toMatchObject({
      code: 'reschedule_tasks_changed',
    });
    expect(await dueOf(first.id)).toEqual(at(10));
    expect(await db.activityLog.count({ where: { action: 'goal_reschedule_applied' } })).toBe(0);
  });

  test('二重確定は1回だけ', async () => {
    const { goal, draft } = await seed();
    const results = await Promise.all([confirm(goal.id, draft.id), confirm(goal.id, draft.id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await db.activityLog.count({ where: { action: 'goal_reschedule_applied' } })).toBe(1);
  });

  test('a calendar sync failure does not fail the confirmation', async () => {
    const { goal, first, draft } = await seed();
    syncFails = true;
    expect((await confirm(goal.id, draft.id)).status).toBe(200);
    expect(await dueOf(first.id)).toEqual(at(18));
  });

  test('a goal without a draft answers null, and bad ids are refused', async () => {
    const goal = await db.project.create({ data: { name: 'empty' } });
    expect(await draftOf(goal.id)).toBeNull();
    expect((await call('/999/reschedule')).status).toBe(404);
    expect((await call('/abc/reschedule')).status).toBe(400);
    expect((await confirm(goal.id, 0)).status).toBe(400);
  });
});
