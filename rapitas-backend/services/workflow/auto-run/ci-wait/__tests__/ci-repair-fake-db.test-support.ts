/**
 * ci-repair-fake-db.test-support
 *
 * In-memory stand-in for the prisma surface the CI-repair admission, the
 * dequeue gate and the preempt park touch (task 1554): one ThemeAutoRun row
 * with CAS updates, theme queue items, ci_repair transition times and the
 * global running count. Test-only.
 */
import type { PrismaClient } from '../../../../../generated/prisma-postgres';

export const THEME = 49;
/** Waiting for CI, now being repaired. */
export const A = 1530;
/** Running in the same theme. */
export const B = 1531;
export const T0 = 1_800_000_000_000;

export type Item = { id: number; taskId: number; status: string; queuedAt: Date; themeId: number };

export interface FakeDb {
  row: {
    themeId: number;
    status: string;
    enabled: boolean;
    currentTaskId: number | null;
    companionTasksJson: string | null;
    lastRunAt: Date;
  };
  items: Item[];
  repairAt: Map<number, Date>;
  workflowStatus: Map<number, string>;
  globalRunning: number;
}

const ACTIVE = ['queued', 'running'];

/** B runs as head; A's repair item is queued after its ci_repair transition. */
export function seedRedCi(): FakeDb {
  return {
    row: {
      themeId: THEME,
      status: 'running',
      enabled: true,
      currentTaskId: B,
      companionTasksJson: '[]',
      lastRunAt: new Date(T0 - 60_000),
    },
    items: [
      { id: 10, taskId: B, status: 'running', queuedAt: new Date(T0 - 120_000), themeId: THEME },
      { id: 11, taskId: A, status: 'queued', queuedAt: new Date(T0), themeId: THEME },
    ],
    repairAt: new Map([[A, new Date(T0 - 1_000)]]),
    workflowStatus: new Map([[B, 'in_progress']]),
    globalRunning: 1,
  };
}

/**
 * Prisma double over a fake DB.
 *
 * @param db - State to read and write / 読み書きする状態
 * @returns Prisma-shaped object / Prisma 互換オブジェクト
 */
export function fakePrisma(db: FakeDb): PrismaClient {
  const matches = (where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => {
      const cur = (db.row as Record<string, unknown>)[k];
      if (v && typeof v === 'object' && 'in' in (v as object)) {
        return ((v as { in: unknown[] }).in ?? []).includes(cur);
      }
      return cur === v;
    });
  return {
    themeAutoRun: {
      findFirst: async () => ({ ...db.row }),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: object }) => {
        if (!matches(where)) return { count: 0 };
        Object.assign(db.row, data);
        return { count: 1 };
      },
    },
    task: {
      findMany: async ({ where }: { where: { id: { in: number[] } } }) =>
        where.id.in.map((id) => ({ id, status: 'in-progress' })),
    },
    workflowQueueItem: {
      findMany: async () =>
        db.items.filter((i) => i.themeId === THEME && ACTIVE.includes(i.status)),
      // Per-task counts serve the dequeue gate; the bare count is the global running total.
      count: async ({ where }: { where?: { taskId?: number } } = {}) =>
        where?.taskId != null
          ? db.items.filter((i) => i.taskId === where.taskId && ACTIVE.includes(i.status)).length
          : db.globalRunning,
    },
    workflowTransition: {
      findFirst: async ({ where }: { where: { taskId: number } }) => {
        const at = db.repairAt.get(where.taskId);
        return at ? { createdAt: at } : null;
      },
    },
  } as unknown as PrismaClient;
}
