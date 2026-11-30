/**
 * manual-run-registry テスト
 *
 * タスク1594: 受け付けた手での実行はロックを持つ間だけ「実行中」に数え、作業
 * ディレクトリは表記違いを同じリポジトリとし、判定の直列化は例外で詰まらない。
 */
import { describe, expect, mock, test } from 'bun:test';

const noop = () => {};
mock.module('../../../../../config/logger', () => ({
  createLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }),
}));
mock.module('../../../../../config/database', () => ({
  prisma: { task: { findUnique: async () => null } },
}));

const { listRunningTaskIds, registerManualRun, serializeManualAdmission } =
  await import('./manual-run-registry');
const { acquireTaskExecutionLock, getTaskExecutionLockOwner, releaseTaskExecutionLock } =
  await import('../../../../../services/agents/task-execution-lock');

type Row = { taskId: number; dir: string | null } | null;
const client = (rows: Row[]) =>
  ({
    agentExecution: {
      findMany: async () =>
        rows.map((r) => ({
          session: r && {
            config: { taskId: r.taskId, task: { theme: { workingDirectory: r.dir } } },
          },
        })),
    },
  }) as never;

const accept = (taskId: number, dir: string) => {
  acquireTaskExecutionLock(taskId);
  const owner = getTaskExecutionLockOwner(taskId)!;
  registerManualRun(taskId, owner, dir);
  return owner;
};

describe('listRunningTaskIds', () => {
  test('ロックを持つ登録だけを返し、表記違いのパスは同じリポジトリになる', async () => {
    const owner = accept(1, 'C:\\Repo');
    expect(await listRunningTaskIds(client([]), 'c:/repo/', 99)).toEqual([1]);
    expect(await listRunningTaskIds(client([]), 'c:/other', 99)).toEqual([]);
    releaseTaskExecutionLock(1, owner);
    expect(await listRunningTaskIds(client([]), 'c:/repo', 99)).toEqual([]);
  });

  test('ロックを取り直した後の古い登録は返さない', async () => {
    const owner = accept(2, '/repo2');
    releaseTaskExecutionLock(2, owner);
    acquireTaskExecutionLock(2);
    expect(await listRunningTaskIds(client([]), '/repo2', 99)).toEqual([]);
    releaseTaskExecutionLock(2);
  });

  test('実行の行は同じリポジトリのものだけを、自分を除き重複なく返す', async () => {
    const rows: Row[] = [
      { taskId: 3, dir: '/Repo3/' },
      { taskId: 3, dir: '/repo3' },
      { taskId: 4, dir: '/elsewhere' },
      { taskId: 5, dir: null },
      { taskId: 99, dir: '/repo3' },
      null,
    ];
    expect(await listRunningTaskIds(client(rows), '/repo3', 99)).toEqual([3]);
  });

  test('実行の行が読めなければ例外を投げる', async () => {
    const broken = {
      agentExecution: {
        findMany: async () => {
          throw new Error('db down');
        },
      },
    } as never;
    await expect(listRunningTaskIds(broken, '/repo', 99)).rejects.toThrow('db down');
  });
});

describe('serializeManualAdmission', () => {
  test('順に 1 件ずつ実行し、例外の後も次へ進む', async () => {
    const order: string[] = [];
    const first = serializeManualAdmission(async () => {
      await new Promise((r) => setTimeout(r, 10));
      order.push('first');
      throw new Error('boom');
    });
    const second = serializeManualAdmission(async () => {
      order.push('second');
      return 2;
    });
    await expect(first).rejects.toThrow('boom');
    expect(await second).toBe(2);
    expect(order).toEqual(['first', 'second']);
  });
});
