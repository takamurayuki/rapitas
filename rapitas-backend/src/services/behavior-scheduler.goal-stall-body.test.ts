/**
 * behavior-scheduler goal stall body test
 *
 * Runs the 9:00 tick through the real goal stall check, its default Prisma
 * store and the real createNotification. The Prisma stand-in returns only the
 * selected fields, so a column missing from the store's select changes the body.
 */
import { describe, it, expect, mock, afterEach, setSystemTime } from 'bun:test';

const noop = async () => undefined;
mock.module('./user-behavior-service', () => ({
  UserBehaviorService: { updateBehaviorSummary: noop },
}));
mock.module('../../services/memory', () => ({ memoryTaskQueue: { enqueue: noop } }));
mock.module('../../services/memory/knowledge-reminder', () => ({ scanAndRemind: noop }));
mock.module('../../services/memory/contradiction-sweep', () => ({ drainStaleConflicts: noop }));
mock.module('../../services/memory/contradiction-negative-cleanup', () => ({
  cleanupNegativeContradictions: noop,
}));
mock.module('../../services/memory/validation', () => ({ revalidatePendingBacklog: noop }));
mock.module('../../services/workflow/learning/workflow-learning-optimizer', () => ({
  generateOptimizationRules: noop,
}));
mock.module('../../services/scheduling/recurring-task-service', () => ({
  processAllPendingRecurrences: noop,
}));
mock.module('../../services/misc/tech-debt-liquidator', () => ({ runScheduledTechDebtScan: noop }));
mock.module('../../services/analytics/project-health-monitor', () => ({
  runProjectHealthScan: noop,
}));
mock.module('../../services/ai/weekly-review-service', () => ({ generateWeeklyReview: noop }));
mock.module('../../services/communication/webhook-notification-service', () => ({
  sendWebhookNotification: noop,
  invalidateWebhookCache: () => undefined,
}));

const old = new Date('2026-12-12T09:00:00');
const goalRow = {
  id: 7,
  name: 'AWS の学習',
  updatedAt: old,
  tasks: [
    {
      id: 1,
      title: '教材を読む',
      status: 'todo',
      parentId: null,
      milestoneId: 100,
      workflowStatus: null,
      createdAt: old,
      updatedAt: old,
    },
  ],
  milestones: [{ id: 100, status: 'open', updatedAt: old }],
  reflections: [],
};

type Select = { [key: string]: true | { select: Select } };

/** Mimics Prisma's `select`: only the requested fields come back. */
function pick(row: Record<string, unknown>, select: Select): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(select).map(([key, wanted]) => {
      if (wanted === true) return [key, row[key]];
      const children = row[key] as Array<Record<string, unknown>>;
      return [key, children.map((child) => pick(child, wanted.select))];
    }),
  );
}

const rows: Array<{ type: string; message: string }> = [];
mock.module('../../config/database', () => ({
  prisma: {
    project: {
      findMany: async ({ select }: { select: Select }) => [pick(goalRow, select)],
    },
    notification: {
      findFirst: async () => null,
      create: async ({ data }: { data: { type: string; message: string } }) => {
        rows.push(data);
        return data;
      },
      count: async () => rows.length,
    },
  },
}));

const { BehaviorScheduler } = await import('./behavior-scheduler');

async function tickAt(iso: string) {
  const realSetInterval = globalThis.setInterval;
  let cb: (() => Promise<void>) | undefined;
  globalThis.setInterval = ((fn: () => Promise<void>, ms?: number) => {
    if (ms === 60_000) cb = fn;
    return 0 as unknown as NodeJS.Timeout;
  }) as typeof setInterval;
  try {
    BehaviorScheduler.start();
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  setSystemTime(new Date(iso));
  await cb?.();
  BehaviorScheduler.stop();
}

describe('BehaviorScheduler goal stall notice body', () => {
  afterEach(() => setSystemTime());

  it('9:00 tick creates the goal stall notice with the next step', async () => {
    await tickAt('2026-12-22T09:00:10');
    expect(rows.filter((r) => r.type === 'goal_stalled').map((r) => r.message)).toEqual([
      '「AWS の学習」が10日間進んでいません。開くか分割を:「教材を読む」（理由: 最も古い未完了のタスク）',
    ]);
  });
});
