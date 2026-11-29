/** CI 修正の割り込みで保留中のタスクの判定を、実 SQLite の保留記録で検証する。 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient as PostgresClient } from '../../generated/prisma-postgres';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';
import { attachAutoRunCardStatus } from './auto-run-card-status';
import { attachCiRepairHold, type TaskLikeForCiRepairHold } from './ci-repair-hold-status';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t1619-hold-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
const client = db as unknown as PostgresClient;

mock.module('../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
const { tasksRoutes } = await import('../../routes/tasks/tasks');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.workflowQueueItem.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
});

type SeedOptions = {
  state?: 'parked' | 'resuming';
  itemStatus?: string;
  result?: string | null;
  task?: { status?: string; haltReason?: string; workflowDisabled?: boolean; parentId?: number };
  missingRepair?: boolean;
  themeId?: number;
};

/** 修正タスクと、その修正に枠を譲った(保留された)タスクを作る。 */
async function seed(options: SeedOptions = {}) {
  const themeId = options.themeId ?? 1;
  const repairTask = await db.task.create({ data: { title: '修正', status: 'in-progress' } });
  const victim = await db.task.create({
    data: { title: '保留される', status: 'in-progress', ...options.task },
  });
  const repair = await db.workflowQueueItem.create({
    data: { taskId: repairTask.id, themeId, status: 'running' },
  });
  const item = await db.workflowQueueItem.create({
    data: { taskId: victim.id, themeId, status: options.itemStatus ?? 'queued' },
  });
  const result =
    options.result !== undefined
      ? options.result
      : JSON.stringify({
          ciRepairYield: {
            repairItemId: repair.id,
            victimItemId: item.id,
            transitionId: 1,
            requestedAt: '2026-11-29T00:00:00Z',
            state: options.state ?? 'parked',
            phase: 'in_progress',
            worktree: null,
          },
        });
  await db.workflowQueueItem.update({ where: { id: item.id }, data: { result } });
  if (options.missingRepair) await db.workflowQueueItem.delete({ where: { id: repair.id } });
  return { repairTask, victim, item };
}

async function annotate(taskId: number) {
  const rows = await db.task.findMany({ where: { id: taskId }, include: { subtasks: true } });
  const [task] = await attachCiRepairHold(client, rows as unknown as TaskLikeForCiRepairHold[]);
  return task;
}

describe('attachCiRepairHold', () => {
  test('parked の保留記録があるタスクは、待っている修正タスクを付ける', async () => {
    const { victim, repairTask } = await seed();
    expect((await annotate(victim.id)).autoRunCiRepairHold).toEqual({
      repairTaskId: repairTask.id,
    });
  });

  test('待ち先の修正項目が削除されていても保留とし、番号は null', async () => {
    const { victim } = await seed({ missingRepair: true });
    expect((await annotate(victim.id)).autoRunCiRepairHold).toEqual({ repairTaskId: null });
  });

  test.each([
    ['再開の取得後(resuming)', { state: 'resuming' }],
    ['取消済みの項目', { itemStatus: 'cancelled' }],
    ['実行中の項目', { itemStatus: 'running' }],
    ['保留記録なし', { result: null }],
    ['壊れた JSON', { result: '{"ciRepairYield":' }],
    ['形が不正な記録', { result: '{"ciRepairYield":{"state":"parked"}}' }],
    ['ブロックされたタスク', { task: { status: 'blocked' } }],
    ['停止理由があるタスク', { task: { haltReason: 'manual_stop' } }],
    ['ワークフロー無効のタスク', { task: { workflowDisabled: true } }],
    ['完了したタスク', { task: { status: 'done' } }],
  ] as const)('%s は保留にしない(null)', async (_name, options) => {
    const { victim } = await seed(options as SeedOptions);
    expect((await annotate(victim.id)).autoRunCiRepairHold).toBeNull();
  });

  test('壊れた記録が混じっても、他のタスクの保留は判定する', async () => {
    const broken = await seed({ result: '{"ciRepairYield":' });
    const held = await seed();
    const rows = (await db.task.findMany({
      where: { id: { in: [broken.victim.id, held.victim.id] } },
      orderBy: { id: 'asc' },
    })) as unknown as TaskLikeForCiRepairHold[];
    await attachCiRepairHold(client, rows);
    expect(rows.map((r) => r.autoRunCiRepairHold)).toEqual([
      null,
      { repairTaskId: held.repairTask.id },
    ]);
  });

  test('子タスクの保留も付ける', async () => {
    const parent = await db.task.create({ data: { title: '親', status: 'todo' } });
    const { repairTask } = await seed({ task: { parentId: parent.id } });
    const annotated = await annotate(parent.id);
    expect(annotated.autoRunCiRepairHold).toBeNull();
    expect(annotated.subtasks?.[0].autoRunCiRepairHold).toEqual({ repairTaskId: repairTask.id });
  });

  test('0件の一覧は問い合わせずに返す', async () => {
    await expect(attachCiRepairHold({} as PostgresClient, [])).resolves.toEqual([]);
  });

  test('読み取りに失敗したら null にして例外を出さない', async () => {
    const failing = {
      workflowQueueItem: { findMany: () => Promise.reject(new Error('db down')) },
    } as unknown as PostgresClient;
    const tasks: TaskLikeForCiRepairHold[] = [{ id: 1, status: 'todo' }];
    await attachCiRepairHold(failing, tasks);
    expect(tasks[0].autoRunCiRepairHold).toBeNull();
  });

  test('一覧の注釈では、保留中は次に着手・順番待ちを出さず、再開すると保留が消える', async () => {
    const theme = await db.theme.create({
      data: { name: 't', isDevelopment: true, workingDirectory: '/repo' },
    });
    const { victim, repairTask, item } = await seed({
      themeId: theme.id,
      task: { status: 'todo' },
    });
    await db.task.update({ where: { id: victim.id }, data: { themeId: theme.id } });
    await db.themeAutoRun.create({
      data: { themeId: theme.id, enabled: true, status: 'running', currentTaskId: victim.id },
    });
    const load = () =>
      db.task.findMany({ where: { id: victim.id }, include: { subtasks: true, theme: true } });

    const [held] = await attachAutoRunCardStatus(client, await load());
    expect(held).toMatchObject({
      autoRunCiRepairHold: { repairTaskId: repairTask.id },
      autoRunCurrent: false,
      autoRunQueued: false,
      autoRunWaitingForSlot: false,
    });

    const stored = await db.workflowQueueItem.findUniqueOrThrow({ where: { id: item.id } });
    await db.workflowQueueItem.update({
      where: { id: item.id },
      data: { result: stored.result!.replace('"parked"', '"resuming"') },
    });
    const [resumed] = await attachAutoRunCardStatus(client, await load());
    expect(resumed).toMatchObject({ autoRunCiRepairHold: null, autoRunCurrent: true });
  });
});

describe('タスクの応答に載ること', () => {
  const get = async (path: string) =>
    (await tasksRoutes.handle(new Request(`http://localhost${path}`))).json();

  test('GET /tasks/:id は保留と待ち先を返し、再開の取得後は null を返す', async () => {
    const { victim, repairTask, item } = await seed();
    expect((await get(`/tasks/${victim.id}`)).autoRunCiRepairHold).toEqual({
      repairTaskId: repairTask.id,
    });
    await db.workflowQueueItem.update({ where: { id: item.id }, data: { status: 'running' } });
    expect((await get(`/tasks/${victim.id}`)).autoRunCiRepairHold).toBeNull();
  });

  test('GET /tasks?since= は、キューだけが変わったタスクを返して表示の消去を届ける', async () => {
    const theme = await db.theme.create({ data: { name: 't' } });
    const { victim, item } = await seed();
    await db.task.update({ where: { id: victim.id }, data: { themeId: theme.id } });
    await Bun.sleep(5);
    const since = new Date().toISOString();
    await Bun.sleep(5);
    await db.workflowQueueItem.update({ where: { id: item.id }, data: { status: 'cancelled' } });
    const body = await get(`/tasks?since=${since}`);
    expect(body.tasks).toHaveLength(1);
    expect(body.tasks[0]).toMatchObject({ id: victim.id, autoRunCiRepairHold: null });
  });

  test('キューを読めなかった差分取得は境界を進めず、次の取得で消去を届け直す', async () => {
    const theme = await db.theme.create({ data: { name: 't' } });
    const { victim, item } = await seed();
    await db.task.update({ where: { id: victim.id }, data: { themeId: theme.id } });
    await Bun.sleep(5);
    const since = new Date().toISOString();
    await Bun.sleep(5);
    await db.workflowQueueItem.update({ where: { id: item.id }, data: { status: 'cancelled' } });

    const delegate = db.workflowQueueItem;
    const original = delegate.findMany;
    delegate.findMany = (() => Promise.reject(new Error('db busy'))) as unknown as typeof original;
    let failed: { nextSince: string; tasks: unknown[] };
    try {
      failed = await get(`/tasks?since=${since}`);
    } finally {
      delegate.findMany = original;
    }
    expect(failed.tasks).toEqual([]);
    expect(failed.nextSince).toBe(since);

    const retried = await get(`/tasks?since=${failed.nextSince}`);
    expect(retried.tasks).toMatchObject([{ id: victim.id, autoRunCiRepairHold: null }]);
  });
});
