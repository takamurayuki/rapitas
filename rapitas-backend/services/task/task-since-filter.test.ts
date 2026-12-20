/** 差分取得の条件が、Task を更新しないキューだけの変化も拾うことを実 SQLite で検証する。 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient as PostgresClient } from '../../generated/prisma-postgres';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';
import { buildTaskSinceConditions } from './task-since-filter';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t1619-since-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
const client = db as unknown as PostgresClient;

const OLD = new Date('2026-01-01T00:00:00Z');
const SINCE = new Date('2026-06-01T00:00:00Z');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.task.deleteMany();
});

const oldTask = (title: string, parentId?: number) =>
  db.task.create({ data: { title, parentId, createdAt: OLD, updatedAt: OLD } });

const oldItem = (taskId: number, result: string | null = null) =>
  db.workflowQueueItem.create({
    data: { taskId, themeId: 1, status: 'queued', result, updatedAt: OLD },
  });

/** GET /tasks?since= と同じ形(親だけ + OR)で行を引く。 */
async function changedIds(since: Date = SINCE) {
  const rows = await db.task.findMany({
    where: { parentId: null, OR: (await buildTaskSinceConditions(client, since)).conditions },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  return rows.map((r) => r.id);
}

describe('buildTaskSinceConditions', () => {
  test('何も更新されていなければ行を返さない', async () => {
    const task = await oldTask('a');
    await oldItem(task.id);
    expect(await changedIds()).toEqual([]);
  });

  test.each([
    ['取得時の保留', { status: 'queued', result: '{"ciRepairYield":{"state":"parked"}}' }],
    ['再開の取得', { status: 'running', result: '{"ciRepairYield":{"state":"resuming"}}' }],
    ['保留記録の削除', { result: '{}' }],
    ['停止による取消', { status: 'cancelled' }],
  ])('%s: Task を更新しなくても行が返る', async (_name, data) => {
    const task = await oldTask('a');
    await oldTask('無関係');
    const item = await oldItem(task.id, '{"ciRepairYield":{"state":"parked"}}');
    await db.workflowQueueItem.update({ where: { id: item.id }, data });
    expect(await changedIds()).toEqual([task.id]);
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).updatedAt).toEqual(OLD);
  });

  test('保留の記録だけが増えたタスクを返す', async () => {
    const task = await oldTask('a');
    const other = await oldTask('無関係');
    const row = { fromStatus: 'verify_done', toStatus: 'verify_done', actor: 'system' };
    await db.workflowTransition.create({
      data: { ...row, taskId: task.id, cause: 'auto_merge_held' },
    });
    await db.workflowTransition.create({
      data: { ...row, taskId: other.id, cause: 'auto_merge_held', createdAt: OLD },
    });
    expect(await changedIds()).toEqual([task.id]);
  });

  test('子タスクの項目が更新されたら親を返す', async () => {
    const parent = await oldTask('親');
    const child = await oldTask('子', parent.id);
    const item = await oldItem(child.id);
    await db.workflowQueueItem.update({ where: { id: item.id }, data: { status: 'cancelled' } });
    expect(await changedIds()).toEqual([parent.id]);
  });

  test('Task 自身と子タスクの更新は従来どおり返る', async () => {
    const own = await oldTask('自身');
    const parent = await oldTask('親');
    const child = await oldTask('子', parent.id);
    await db.task.update({ where: { id: own.id }, data: { title: 'x' } });
    await db.task.update({ where: { id: child.id }, data: { title: 'y' } });
    expect(await changedIds()).toEqual([own.id, parent.id]);
  });

  test('since と同じ時刻の項目は含めない', async () => {
    const task = await oldTask('a');
    await oldItem(task.id);
    expect(await changedIds(OLD)).toEqual([]);
  });

  test('更新された項目が大量でも問い合わせが失敗しない', async () => {
    const task = await oldTask('a');
    // 長く開いていなかった画面の since は、数千件の項目に当たり得る。
    for (let chunk = 0; chunk < 8; chunk++) {
      await db.workflowQueueItem.createMany({
        data: Array.from({ length: 500 }, (_, i) => ({ taskId: chunk * 500 + i + 100_000 })),
      });
    }
    const item = await oldItem(task.id);
    await db.workflowQueueItem.update({ where: { id: item.id }, data: { status: 'cancelled' } });
    expect(await changedIds()).toEqual([task.id]);
  });

  test('読み取れた場合は complete(境界を進めてよい)', async () => {
    expect((await buildTaskSinceConditions(client, SINCE)).complete).toBe(true);
  });

  test('キューの読み取りに失敗したら従来の2条件と complete=false を返す', async () => {
    const failing = {
      workflowQueueItem: { findMany: () => Promise.reject(new Error('db down')) },
    } as unknown as PostgresClient;
    expect(await buildTaskSinceConditions(failing, SINCE)).toEqual({
      conditions: [
        { updatedAt: { gt: SINCE } },
        { subtasks: { some: { updatedAt: { gt: SINCE } } } },
      ],
      complete: false,
    });
  });
});
