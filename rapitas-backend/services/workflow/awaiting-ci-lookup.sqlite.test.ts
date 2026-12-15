/** 枠の割り振り側の CI 待ち判定を、実 SQLite のケース表で固定する（task 1823）。 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';
import { AWAITING_CI_CASES, historyOf, type AwaitingCiCase } from './awaiting-ci-cases.fixture';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t1823-lookup-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

// listAwaitingCi reads the barrel client, so point it at the real SQLite database.
mock.module('../../config', () => ({ prisma: db }));
const { readTaskAwaitingCi, isTaskAwaitingCi, listAwaitingCi } =
  await import('./awaiting-ci-lookup');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.workflowTransition.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
});

async function seed(c: AwaitingCiCase | string[], haltReason: string | null = null) {
  const theme = await db.theme.create({
    data: { name: 'テーマ', isDevelopment: true, workingDirectory: '/repo' },
  });
  const task = await db.task.create({
    data: {
      title: 'CI 待ち',
      themeId: theme.id,
      status: 'in-progress',
      workflowStatus: 'verify_done',
      haltReason,
    },
  });
  const causes = Array.isArray(c) ? ['verify_awaiting_required_merge', ...c] : historyOf(c);
  for (const [i, cause] of causes.entries()) {
    await db.workflowTransition.create({
      data: {
        taskId: task.id,
        actor: 'system',
        fromStatus: 'verify_done',
        toStatus: 'verify_done',
        cause,
        createdAt: new Date(Date.UTC(2026, 10, 27, 0, i)),
      },
    });
  }
  return { theme, task };
}

describe('枠の割り振り側の CI 待ち判定', () => {
  test.each(AWAITING_CI_CASES)('$name', async (c) => {
    const { expected } = c;
    const { theme, task } = await seed(c);
    expect(await readTaskAwaitingCi(task.id, db)).toBe(expected);
    expect(await isTaskAwaitingCi(task.id, db)).toBe(expected);
    const listed = await listAwaitingCi(theme.id);
    expect(listed.map((e) => e.taskId)).toEqual(expected ? [task.id] : []);
  });

  test('停止中のタスクは継続系が最新でも CI 待ちではない', async () => {
    const { task } = await seed(['auto_merge_cancelled_rerun'], 'manual_stop');
    expect(await readTaskAwaitingCi(task.id, db)).toBe(false);
  });

  test('遷移が無いタスクは CI 待ちではない', async () => {
    const task = await db.task.create({
      data: { title: 'x', status: 'in-progress', workflowStatus: 'verify_done' },
    });
    expect(await readTaskAwaitingCi(task.id, db)).toBe(false);
  });
  test('継続系だけで保留の記録が無いタスクは CI 待ちではない', async () => {
    const theme = await db.theme.create({
      data: { name: 'テーマ', isDevelopment: true, workingDirectory: '/repo' },
    });
    const task = await db.task.create({
      data: {
        title: '保留なし',
        themeId: theme.id,
        status: 'in-progress',
        workflowStatus: 'verify_done',
      },
    });
    await db.workflowTransition.create({
      data: {
        taskId: task.id,
        actor: 'system',
        fromStatus: 'verify_done',
        toStatus: 'verify_done',
        cause: 'auto_merge_cancelled_rerun',
      },
    });
    expect(await readTaskAwaitingCi(task.id, db)).toBe(false);
    expect((await listAwaitingCi(theme.id)).length).toBe(0);
  });

  test('読み取りに失敗すると readTaskAwaitingCi は投げ、isTaskAwaitingCi は false を返す', async () => {
    const broken = {
      task: { findUnique: () => Promise.reject(new Error('db down')) },
      workflowTransition: { findFirst: () => Promise.reject(new Error('db down')) },
    } as unknown as Parameters<typeof readTaskAwaitingCi>[1];
    await expect(readTaskAwaitingCi(1, broken)).rejects.toThrow('db down');
    expect(await isTaskAwaitingCi(1, broken)).toBe(false);
  });
});
