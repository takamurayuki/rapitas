/**
 * dependency-refs-table.test
 *
 * A task named in the text is not a prerequisite when the dependency table
 * says that task waits for this one: the text would describe a cycle.
 */
import { describe, expect, test } from 'bun:test';
import { dropRefsWaitingOnSelf } from '../dependency-refs-table';

type Where = { taskId: { in: number[] }; dependsOnTaskId: number };
const db = (rows: Array<{ taskId: number; dependsOnTaskId: number }>) => ({
  taskDependency: {
    findMany: async (a: { where: Where }) =>
      rows
        .filter(
          (r) =>
            a.where.taskId.in.includes(r.taskId) && r.dependsOnTaskId === a.where.dependsOnTaskId,
        )
        .map((r) => ({ taskId: r.taskId })),
  },
});

describe('dropRefsWaitingOnSelf', () => {
  // Task 1957's re-written plan (2026-12-16): "1957 を 1958 に依存させると循環し、両方が止まる".
  test('drops a named task that already waits for this one', async () => {
    const prisma = db([{ taskId: 1958, dependsOnTaskId: 1957 }]);
    expect(await dropRefsWaitingOnSelf(prisma, 1957, [1958, 77])).toEqual([77]);
  });

  test('keeps a named task the table does not link back', async () => {
    const prisma = db([{ taskId: 1958, dependsOnTaskId: 5 }]);
    expect(await dropRefsWaitingOnSelf(prisma, 1957, [1958])).toEqual([1958]);
  });

  test('keeps a link in the other direction (this task waits for it)', async () => {
    const prisma = db([{ taskId: 1957, dependsOnTaskId: 1958 }]);
    expect(await dropRefsWaitingOnSelf(prisma, 1957, [1958])).toEqual([1958]);
  });

  test('asks nothing when no task is named', async () => {
    let asked = 0;
    const prisma = { taskDependency: { findMany: async () => (asked++, []) } };
    expect(await dropRefsWaitingOnSelf(prisma, 1957, [])).toEqual([]);
    expect(asked).toBe(0);
  });

  test.each([
    [
      'the read fails',
      { taskDependency: { findMany: async () => Promise.reject(new Error('db')) } },
    ],
    ['the table cannot be read', {}],
  ])('keeps every named task when %s', async (_name, prisma) => {
    expect(await dropRefsWaitingOnSelf(prisma, 1957, [1958])).toEqual([1958]);
  });
});
