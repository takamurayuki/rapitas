/**
 * queue-dequeue-order.test
 *
 * The read behaviour of orderByTaskPriority (task 1788): no read when there is
 * nothing to compare, and the queue order survives a failed read.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const findMany = mock(async () => [] as Array<{ id: number; priority: string }>);
const logger = { info() {}, debug() {}, warn() {}, error() {} };
mock.module('../../config', () => ({
  prisma: { task: { findMany } },
  createLogger: () => logger,
}));
mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));

const { orderByTaskPriority } = await import('./queue-dequeue-order');

const item = (taskId: number, priority = 50) => ({ taskId, priority });
const ids = (list: Array<{ taskId: number }>) => list.map((c) => c.taskId);

beforeEach(() => {
  findMany.mockReset().mockResolvedValue([]);
});

describe('orderByTaskPriority', () => {
  test('0件と1件ではタスクを読まない', async () => {
    expect(await orderByTaskPriority([])).toEqual([]);
    expect(ids(await orderByTaskPriority([item(1)]))).toEqual([1]);
    expect(findMany).not.toHaveBeenCalled();
  });

  test('urgent から low の順に並べ、同順位は入力順を保つ', async () => {
    findMany.mockResolvedValue([
      { id: 1, priority: 'low' },
      { id: 2, priority: 'medium' },
      { id: 3, priority: 'urgent' },
      { id: 4, priority: 'high' },
      { id: 5, priority: 'high' },
    ]);
    const ordered = await orderByTaskPriority([1, 2, 3, 4, 5].map((id) => item(id)));
    expect(ids(ordered)).toEqual([3, 4, 5, 2, 1]);
  });

  test('行の無いタスクと不明な優先度は medium 扱い', async () => {
    findMany.mockResolvedValue([
      { id: 1, priority: 'low' },
      { id: 3, priority: '???' },
      { id: 4, priority: 'high' },
    ]);
    const ordered = await orderByTaskPriority([item(1), item(2), item(3), item(4)]);
    expect(ids(ordered)).toEqual([4, 2, 3, 1]);
  });

  test('読み取りに失敗したら元の順を返す', async () => {
    findMany.mockRejectedValue(new Error('db locked'));
    expect(ids(await orderByTaskPriority([item(2), item(1)]))).toEqual([2, 1]);
  });
});
