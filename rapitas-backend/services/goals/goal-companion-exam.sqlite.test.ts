/**
 * goal-companion-exam.sqlite.test
 *
 * One non-development goal (passing the Applied Information Technology
 * Engineer exam) from creation to a reached milestone, through the production
 * routes against a real SQLite database (task 2304). No model call belongs to
 * this flow.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Elysia } from 'elysia';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-companion-exam-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
const createLogger = () => ({ info() {}, warn() {}, error() {}, debug() {} });
const modelCalls: unknown[] = [];

const databaseModule = { ensureDatabaseConnection: () => Promise.resolve(), prisma: db };
mock.module('../../config/database', () => databaseModule);
mock.module('../../config/logger', () => ({
  createLogger,
  logger: createLogger(),
  getBackendLogFilePath: () => join(dir, 'backend.log'),
}));
mock.module('../../config', () => ({
  ...databaseModule,
  createLogger,
  logger: createLogger(),
  getDbProvider: () => 'sqlite',
  getInsensitiveMode: () => undefined,
  getProjectRoot: () => dir,
}));
mock.module('../scheduling/task-calendar-sync', () => ({
  syncTaskToCalendar: async () => {},
  syncCalendarToTask: async () => {},
}));
mock.module('../communication/realtime-service', () => ({
  realtimeService: { sendTaskUpdate() {}, broadcast() {}, broadcastAll() {} },
}));
const aiClient = await import('../../utils/ai-client');
mock.module('../../utils/ai-client', () => ({
  ...aiClient,
  sendAIMessage: async (...args: unknown[]) => {
    modelCalls.push(args);
    throw new Error('no model call belongs to this flow');
  },
}));

const { errorHandler } = await import('../../middleware/error-handler');
const { projectsRoutes } = await import('../../routes/organization/projects');
const { milestonesRoutes } = await import('../../routes/organization/milestones');
const { default: studyRoutes } = await import('../../routes/organization/goal-study.routes');
const { default: reflectionRoutes } =
  await import('../../routes/organization/goal-reflection.routes');
const { default: achievementRoutes } =
  await import('../../routes/organization/milestone-achievement.routes');
const { default: insightsRoutes } = await import('../../routes/organization/goal-insights.routes');
const { taskMutationRoutes } = await import('../../routes/tasks/core/task-mutation-routes');
const { notifyStalledGoals } = await import('./goal-stall-notice');

const app = new Elysia()
  .use(errorHandler)
  .use(projectsRoutes)
  .use(milestonesRoutes)
  .use(studyRoutes)
  .use(reflectionRoutes)
  .use(achievementRoutes)
  .use(insightsRoutes)
  .use(new Elysia({ prefix: '/tasks' }).use(taskMutationRoutes));

const DAY_MS = 86_400_000;
const PAGE = { 'x-rapitas-source': 'ui' };

/** Call a production route and return its parsed body, failing on a non-2xx status. */
async function call(method: string, path: string, body?: unknown) {
  const res = await app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: { ...PAGE, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return JSON.parse(text);
}

/**
 * Wait for the fire-and-forget work of a completion (deliverable entry and the
 * milestone confirm notice) so it cannot run into the disconnect. Bounded.
 */
async function settleCompletion(taskId: number) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const record = await db.taskDeliverableCompletion.findFirst({ where: { taskId } });
    const notice = await db.notification.findFirst({
      where: { type: 'milestone_confirm_requested' },
    });
    if (record && record.state !== 'pending' && notice) return;
    await Bun.sleep(20);
  }
  throw new Error('completion follow-up did not settle in time');
}

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

describe('goal companion outside development', () => {
  test('応用情報の合格ゴールを作成から節目の到達まで通す', async () => {
    // Step 1: the goal, its three milestones and one task on the first of them.
    const goalName = '応用情報技術者試験に合格する';
    const goal = await call('POST', '/projects', { name: goalName });
    const yesterday = new Date(Date.now() - DAY_MS).toISOString();
    const criteria = ['過去問3回分で6割以上'];
    const milestones = [];
    for (const [name, dueDate] of [
      ['午前の過去問で6割', undefined],
      ['午後の過去問で6割', yesterday],
      ['本番の受験', yesterday],
    ] as const) {
      milestones.push(
        await call('POST', '/milestones', {
          name,
          projectId: goal.id,
          acceptanceCriteria: criteria,
          ...(dueDate && { dueDate }),
        }),
      );
    }
    const task = await call('POST', '/tasks', {
      title: '午前の過去問を解く',
      projectId: goal.id,
      milestoneId: milestones[0].id,
    });
    const created = await db.project.findUniqueOrThrow({
      where: { id: goal.id },
      include: { milestones: { orderBy: { id: 'asc' } }, tasks: true },
    });
    expect(created.name).toBe(goalName);
    expect(created.milestones.map((m) => m.name)).toEqual([
      '午前の過去問で6割',
      '午後の過去問で6割',
      '本番の受験',
    ]);
    expect(created.tasks).toMatchObject([{ id: task.id, milestoneId: milestones[0].id }]);

    // Step 2: the study config is stored and reads back.
    const saved = await call('PUT', `/goals/${goal.id}/study-config`, {
      kinds: [
        { name: '午前', passingScore: 60, maxScore: 100 },
        { name: '午後', passingScore: 60, maxScore: 100 },
      ],
      fields: [{ name: 'ネットワーク' }],
    });
    const config = await call('GET', `/goals/${goal.id}/study-config`);
    expect(config).toEqual(saved);
    expect(config.kinds.map((k: { name: string }) => k.name)).toEqual(['午前', '午後']);

    // Step 3: a result is recorded and shows in the summary.
    const [morning] = config.kinds;
    const [field] = config.fields;
    const todayInJapan = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
    await call('POST', `/tasks/${task.id}/study-results`, {
      kindId: morning.id,
      score: 65,
      mistakes: [{ fieldId: field.id, count: 3 }],
      solvedOn: todayInJapan,
    });
    const summary = await call('GET', `/goals/${goal.id}/study-summary`);
    expect(summary.kinds[0]).toMatchObject({
      recent: [{ taskId: task.id, score: 65, solvedOn: todayInJapan }],
      status: 'pass',
      weakestField: { id: field.id, name: 'ネットワーク', count: 3 },
    });

    // The metrics route reads the real clock, so the rows move 15 days into the past.
    const lastMoved = new Date(Date.now() - 15 * DAY_MS);
    const past = { createdAt: lastMoved, updatedAt: lastMoved };
    await db.project.update({ where: { id: goal.id }, data: past });
    await db.milestone.updateMany({ data: past });
    await db.task.updateMany({ data: past });

    // Step 4: below the seven days nothing is said; after 15 days, one notice.
    const stalled = () => db.notification.findMany({ where: { type: 'goal_stalled' } });
    await notifyStalledGoals(new Date(lastMoved.getTime() + 6 * DAY_MS));
    expect(await stalled()).toEqual([]);
    await notifyStalledGoals(new Date(lastMoved.getTime() + 15 * DAY_MS));
    const notices = await stalled();
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain('15日間');
    expect(notices[0].message).toContain('開くか分割を:「午前の過去問を解く」');

    // The same stall is announced once.
    await notifyStalledGoals(new Date(lastMoved.getTime() + 15 * DAY_MS));
    expect(await stalled()).toHaveLength(1);

    // Step 5: the reflection is recorded, then the person resumes by finishing the task.
    const note = '通勤中に過去問を再開する';
    await call('PUT', `/goals/${goal.id}/reflections`, { rating: 3, note });
    expect(await call('GET', `/goals/${goal.id}/reflections`)).toMatchObject([{ rating: 3, note }]);
    await call('PATCH', `/tasks/${task.id}`, { status: 'done' });
    const done = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(done.completedAt).not.toBeNull();
    await settleCompletion(task.id);
    // A task with no verify/research gets no note; `failed` would mean the follow-up broke.
    expect(
      await db.taskDeliverableCompletion.findFirstOrThrow({ where: { taskId: task.id } }),
    ).toMatchObject({ state: 'not_eligible' });

    // Step 6: the person confirms the first milestone from the screen.
    const evidence = '午前の過去問3回分で65点、70点、68点だった';
    const confirmPath = `/milestones/${milestones[0].id}/confirm`;
    const loadFirst = () => db.milestone.findUniqueOrThrow({ where: { id: milestones[0].id } });
    await expect(call('POST', confirmPath, { checkedCriteria: [], evidence })).rejects.toThrow(
      'milestone_criteria_unchecked',
    );
    expect(await loadFirst()).toMatchObject({ status: 'open', evidence: null, reachedAt: null });
    await call('POST', confirmPath, { checkedCriteria: criteria, evidence });
    const reached = await loadFirst();
    expect(reached).toMatchObject({ status: 'reached', evidence });
    expect(reached.reachedAt).not.toBeNull();
    // A second confirmation is refused and leaves the record as it was.
    await expect(
      call('POST', confirmPath, { checkedCriteria: criteria, evidence: '書き直し' }),
    ).rejects.toThrow('milestone_already_reached');
    expect(await loadFirst()).toEqual(reached);

    // Step 7: one of three reached, and the one stall was resumed.
    const insights = await call('GET', '/goal-insights?period=all');
    expect(insights.overall.reachRate).toMatchObject({ numerator: 1, denominator: 3 });
    expect(insights.overall.resumeRate).toMatchObject({ numerator: 1, denominator: 1 });

    expect(modelCalls).toEqual([]);
  }, 30_000);
});
