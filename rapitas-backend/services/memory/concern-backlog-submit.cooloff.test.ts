/**
 * concern-backlog-submit.cooloff.test
 *
 * A concern whose follow-up task was discarded (cancelled or deleted) is not
 * filed again for 14 days. Every case goes through submitConcern; the DB is
 * replaced by fakes that honor `select`, `where` and `orderBy`.
 */
import { afterAll, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import type { SubmitConcernInput } from './concern-backlog-types';

const NOW = new Date('2026-12-29T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

type ConcernRow = { id: number; sourceId: string; category: string };
type TaskRow = { status: string; updatedAt: Date };
type TrashRow = {
  originalTaskId: number;
  restoredAt: Date | null;
  deletedAt: Date;
  snapshotJson: string;
};
type Select = Record<string, boolean>;

let concerns: ConcernRow[] = [];
let tasks = new Map<number, TaskRow>();
let trash: TrashRow[] = [];
let trashReadFails = false;
let createCount = 0;

// Returning only the selected columns makes a forgotten `select` entry visible.
const pick = (row: object, select: Select) =>
  Object.fromEntries(Object.entries(row).filter(([key]) => select[key]));

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: async () => {},
  prisma: {
    knowledgeEntry: {
      findMany: async (args: { select: Select }) => concerns.map((r) => pick(r, args.select)),
      create: async () => {
        createCount += 1;
        return { id: 999 };
      },
    },
    task: {
      findUnique: async (args: { where: { id: number }; select: Select }) => {
        const row = tasks.get(args.where.id);
        return row ? pick(row, args.select) : null;
      },
    },
    deletedTask: {
      findFirst: async (args: {
        where: { originalTaskId: number; restoredAt?: null };
        orderBy?: { deletedAt: 'asc' | 'desc' };
        select: Select;
      }) => {
        if (trashReadFails) throw new Error('trash read failed');
        const sign = args.orderBy?.deletedAt === 'desc' ? -1 : 1;
        const [row] = trash
          .filter((r) => r.originalTaskId === args.where.originalTaskId)
          .filter((r) => args.where.restoredAt !== null || r.restoredAt === null)
          .sort((a, b) => sign * (a.deletedAt.getTime() - b.deletedAt.getTime()));
        return row ? pick(row, args.select) : null;
      },
    },
    theme: { findFirst: async () => null },
  },
}));

const { submitConcern } = await import('./concern-backlog-submit');

const concern = (taskId: number, category = 'bug', id = taskId): ConcernRow => ({
  id,
  sourceId: `task_${taskId}`,
  category,
});

const deleted = (
  taskId: number,
  days: number,
  status = 'todo',
  restoredAt: Date | null = null,
): TrashRow => ({
  originalTaskId: taskId,
  restoredAt,
  deletedAt: daysAgo(days),
  snapshotJson: JSON.stringify({ task: { id: taskId, status } }),
});

const file = (type?: SubmitConcernInput['type']) =>
  submitConcern({ title: 't', detail: 'd', type, themeId: 1, dedupKey: 'cooloff' });

async function expectFiled(type?: SubmitConcernInput['type']) {
  const result = await file(type);
  expect(result.outcome).toBe('created');
  expect(createCount).toBe(1);
}

async function expectMerged(id: number) {
  const result = await file();
  expect(result).toMatchObject({ id, outcome: 'reused', stored: false });
  expect(createCount).toBe(0);
}

beforeEach(() => {
  setSystemTime(NOW);
  concerns = [concern(10)];
  tasks = new Map();
  trash = [];
  trashReadFails = false;
  createCount = 0;
});

afterAll(() => {
  setSystemTime();
});

describe('discarded follow-up cool-off: scenario table', () => {
  test('行1: done の後続タスクは起票し直す', async () => {
    tasks.set(10, { status: 'done', updatedAt: daysAgo(1) });
    await expectFiled();
  });

  test('行2: 3日前に cancelled の後続タスクは起票し直さない', async () => {
    tasks.set(10, { status: 'cancelled', updatedAt: daysAgo(3) });
    await expectMerged(10);
  });

  test('行3: 15日前に cancelled の後続タスクは起票し直す', async () => {
    tasks.set(10, { status: 'cancelled', updatedAt: daysAgo(15) });
    await expectFiled();
  });

  test('行4: 3日前に削除した後続タスクは起票し直さない', async () => {
    trash = [deleted(10, 3)];
    await expectMerged(10);
  });

  test('行5: 15日前に削除した後続タスクは起票し直す', async () => {
    trash = [deleted(10, 15)];
    await expectFiled();
  });

  test('行6: Task にも DeletedTask にも無ければ起票し直す', async () => {
    await expectFiled();
  });

  test('行7: 未終了の後続タスクは起票し直さない', async () => {
    tasks.set(10, { status: 'todo', updatedAt: daysAgo(30) });
    await expectMerged(10);
  });

  test('行8: failed の後続タスクは起票し直す', async () => {
    tasks.set(10, { status: 'failed', updatedAt: daysAgo(1) });
    await expectFiled();
  });

  test('行9: security の懸念は cancelled でも起票し直す', async () => {
    concerns = [concern(10, 'security')];
    tasks.set(10, { status: 'cancelled', updatedAt: daysAgo(3) });
    await expectFiled();
  });
});

describe('discarded follow-up cool-off: boundaries', () => {
  test('境界: 既存の懸念が無ければ起票する', async () => {
    concerns = [];
    await expectFiled();
  });

  test('境界: 掃除で移った完了タスクは起票し直す', async () => {
    for (const status of ['done', 'completed']) {
      createCount = 0;
      trash = [deleted(10, 3, status)];
      await expectFiled();
    }
  });

  test('境界: 読めない退避内容は冷却する', async () => {
    for (const snapshotJson of ['{broken', 'null']) {
      trash = [{ ...deleted(10, 3), snapshotJson }];
      await expectMerged(10);
    }
  });

  test('境界: 復元済みの削除行は冷却しない', async () => {
    trash = [deleted(10, 3, 'todo', daysAgo(2))];
    await expectFiled();
  });

  test('境界: ちょうど14日は起票し直す', async () => {
    tasks.set(10, { status: 'cancelled', updatedAt: daysAgo(14) });
    await expectFiled();

    createCount = 0;
    tasks.clear();
    trash = [deleted(10, 14)];
    await expectFiled();
  });

  test('境界: 14日の手前は寄せる', async () => {
    const almost = new Date(daysAgo(14).getTime() + 60_000);
    tasks.set(10, { status: 'cancelled', updatedAt: almost });
    await expectMerged(10);

    tasks.clear();
    trash = [{ ...deleted(10, 14), deletedAt: almost }];
    await expectMerged(10);
  });

  test('境界: 今回の type が security なら起票し直す', async () => {
    tasks.set(10, { status: 'cancelled', updatedAt: daysAgo(3) });
    await expectFiled('security');
  });

  test('境界: 削除行が複数なら最新を使う', async () => {
    trash = [deleted(10, 20), deleted(10, 3)];
    await expectMerged(10);
  });

  test('境界: どれか1件が冷却中なら寄せる', async () => {
    concerns = [concern(10), concern(11)];
    tasks.set(10, { status: 'done', updatedAt: daysAgo(1) });
    tasks.set(11, { status: 'cancelled', updatedAt: daysAgo(3) });
    await expectMerged(11);
  });

  test('境界: 削除行が読めなければ起票する', async () => {
    trash = [deleted(10, 3)];
    trashReadFails = true;
    await expectFiled();
  });
});
