/**
 * status-prisma-source questions tests (task 1604, plan R4)
 *
 * The real source's waiting-task read: capped at MAX_WAITING_TASKS + 1 by
 * default (the reply proposal relies on that), every match with
 * `{ all: true }` (the status answer). The database is a stand-in whose
 * answer follows the `take` it is given, so a read that keeps any cap shows.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

interface FindManyArgs {
  where?: unknown;
  select?: unknown;
  orderBy?: unknown;
  take?: number;
}

let rows: Array<{ id: number }> = [];
let calls: FindManyArgs[] = [];

const prismaStub = {
  task: {
    findMany: async (args: FindManyArgs) => {
      calls.push(args);
      return args.take === undefined ? rows : rows.slice(0, args.take);
    },
  },
};
mock.module('../../../config/database', () => ({
  prisma: prismaStub,
  ensureDatabaseConnection: async () => {},
}));

const { createPrismaStatusSource } = await import('./status-prisma-source');
const { MAX_WAITING_TASKS } = await import('./status-source');

const make = (n: number) => Array.from({ length: n }, (_, i) => ({ id: 3000 + i }));

beforeEach(() => {
  rows = [];
  calls = [];
});

describe('listTasksByWorkflowStatus', () => {
  test.each([MAX_WAITING_TASKS, MAX_WAITING_TASKS + 1, MAX_WAITING_TASKS + 2])(
    'all:true returns every one of %i matches and sets no take',
    async (n) => {
      rows = make(n);
      const got = await createPrismaStatusSource().listTasksByWorkflowStatus('awaiting_question', {
        all: true,
      });
      expect(got).toHaveLength(n);
      expect(calls[0]).not.toHaveProperty('take');
    },
  );

  test('without all it keeps the capped read of MAX_WAITING_TASKS + 1', async () => {
    rows = make(MAX_WAITING_TASKS + 2);
    const got = await createPrismaStatusSource().listTasksByWorkflowStatus('awaiting_question');
    expect(got).toHaveLength(MAX_WAITING_TASKS + 1);
    expect(calls[0].take).toBe(MAX_WAITING_TASKS + 1);
  });

  test('all:false is the capped read too', async () => {
    rows = make(MAX_WAITING_TASKS + 2);
    await createPrismaStatusSource().listTasksByWorkflowStatus('awaiting_question', {
      all: false,
    });
    expect(calls[0].take).toBe(MAX_WAITING_TASKS + 1);
  });

  test('both reads keep the same filter and the oldest-first order', async () => {
    const source = createPrismaStatusSource();
    await source.listTasksByWorkflowStatus('awaiting_question');
    await source.listTasksByWorkflowStatus('awaiting_question', { all: true });
    for (const c of calls) {
      expect(c.where).toEqual({
        workflowStatus: 'awaiting_question',
        status: { notIn: ['done', 'cancelled'] },
      });
      expect(c.orderBy).toEqual({ updatedAt: 'asc' });
    }
  });

  test('no match is an empty list, and a failed read throws', async () => {
    expect(
      await createPrismaStatusSource().listTasksByWorkflowStatus('awaiting_question', {
        all: true,
      }),
    ).toEqual([]);
    prismaStub.task.findMany = async () => {
      throw new Error('db down');
    };
    await expect(
      createPrismaStatusSource().listTasksByWorkflowStatus('awaiting_question', { all: true }),
    ).rejects.toThrow('db down');
  });
});
