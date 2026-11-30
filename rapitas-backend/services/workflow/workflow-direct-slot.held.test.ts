/**
 * workflow-direct-slot.held.test
 *
 * Task 1574: an advance the implementer gate held did no work, so the direct
 * slot's item goes back to `queued` instead of `completed` — otherwise the
 * task would drop out of the queue. Uses an in-memory fake of the delegates.
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

type Item = {
  id: number;
  taskId: number;
  status: string;
  startedAt?: Date | null;
  completedAt?: Date | null;
};
let items: Item[] = [];

const delegate = {
  workflowQueueItem: {
    findFirst: async () => null,
    count: async () => 0,
    create: async ({ data }: { data: Omit<Item, 'id'> }) => {
      const row = { id: items.length + 1, ...data };
      items.push(row);
      return row;
    },
    updateMany: async (a: { where: { id: number; status: string }; data: Partial<Item> }) => {
      const row = items.find((i) => i.id === a.where.id && i.status === a.where.status);
      if (row) Object.assign(row, a.data);
      return { count: row ? 1 : 0 };
    },
  },
  task: { findUnique: async () => ({ themeId: 35, workflowStatus: 'plan_approved' }) },
  themeAutoRun: { findFirst: async () => ({ status: 'paused_user' }) },
};
mock.module('../../config', () => ({
  prisma: {
    ...delegate,
    $transaction: async (fn: (tx: typeof delegate) => Promise<unknown>) => fn(delegate),
  },
}));
mock.module('./workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => ({ getMaxConcurrency: () => 1 }) },
}));

const { runWithDirectSlotIfPaused } = await import('./workflow-direct-slot');

beforeEach(() => {
  items = [];
});

describe('direct slot after the advance', () => {
  test('held → the item goes back to queued with no start or completion time', async () => {
    const r = await runWithDirectSlotIfPaused(7, async () => ({
      success: true,
      skipped: true,
      held: 'not_enrolled',
    }));
    expect(r.status).toBe('ran');
    expect(items).toEqual([
      expect.objectContaining({ status: 'queued', startedAt: null, completedAt: null }),
    ]);
  });

  test('a finished advance still completes the item', async () => {
    await runWithDirectSlotIfPaused(7, async () => ({ success: true }));
    expect(items[0]!.status).toBe('completed');
  });
});
