/**
 * behavior-scheduler goal stall body test
 *
 * Runs the 9:00 tick through the real goal stall check, its default Prisma
 * store and the real createNotification. The Prisma stand-in returns only the
 * selected fields, so a column missing from the store's select changes the body.
 */
import { describe, it, expect, mock, beforeEach, afterEach, setSystemTime } from 'bun:test';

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
const older = new Date('2026-12-01T09:00:00');
// 16 characters or more, so the body changes when names are not shortened.
const GOAL_NAME = 'AWS 認定資格の試験に合格するための学習';
const TASK_TITLE = '公式の模擬試験を最後まで解いて復習する';
const HEAD = '「AWS 認定資格の試験に合格す…」が10日間進んでいません。';

const task = (over: Record<string, unknown>) => ({
  id: 1,
  title: '後で選ばれないタスク',
  status: 'todo',
  parentId: null,
  milestoneId: 100,
  workflowStatus: null,
  createdAt: old,
  updatedAt: old,
  pomodoroSessions: [],
  ...over,
});

// Each decoy wins when one selected column (status, parentId, milestoneId,
// createdAt, id) is missing from the store's read.
const candidates = [
  task({ id: 1 }),
  task({ id: 2, status: 'done', createdAt: new Date('2026-11-01T09:00:00') }),
  task({ id: 3, parentId: 5, createdAt: new Date('2026-11-02T09:00:00') }),
  task({ id: 4, milestoneId: 999, createdAt: new Date('2026-11-03T09:00:00') }),
  task({ id: 6, createdAt: older }),
  task({ id: 5, createdAt: older, title: TASK_TITLE }),
];

const goalRow = {
  id: 7,
  name: GOAL_NAME,
  updatedAt: old,
  tasks: candidates,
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

const bodies = () => rows.filter((r) => r.type === 'goal_stalled').map((r) => r.message);

describe('BehaviorScheduler goal stall notice body', () => {
  beforeEach(() => {
    rows.length = 0;
    goalRow.tasks = candidates;
  });
  afterEach(() => setSystemTime());

  it('9:00 tick creates the goal stall notice with the next step', async () => {
    await tickAt('2026-12-22T09:00:10');
    expect(bodies()).toEqual([
      `${HEAD}開くか分割を:「公式の模擬試験を最後まで解いて…」（理由: 最も古い未完了のタスク）`,
    ]);
  });

  it('9:00 tick puts an awaiting question before the oldest task', async () => {
    goalRow.tasks = [
      ...candidates,
      task({ id: 8, workflowStatus: 'awaiting_question', title: TASK_TITLE }),
    ];
    await tickAt('2026-12-22T09:00:10');
    expect(bodies()).toEqual([
      `${HEAD}質問に回答を:「公式の模擬試験を最後まで解いて…」（理由: 回答待ち）`,
    ]);
  });
});
