/**
 * behavior-scheduler goal-weekly-review wiring test
 *
 * Runs the real weekly review and its Prisma store from the minute tick,
 * against a fake database: one notice and one draft, no due date written.
 */
import { describe, it, expect, mock, afterEach, setSystemTime } from 'bun:test';

const noop = async () => undefined;

const records: Array<{ projectId: number; metadata: string }> = [];
const notices: Array<{ type: string; link?: string; message: string }> = [];
let taskWrites = 0;
const write = async () => {
  taskWrites++;
  return {};
};
const goal = {
  id: 3,
  name: '試験に合格',
  workspaceId: null,
  milestones: [],
  tasks: [
    {
      id: 7,
      title: '過去問',
      status: 'todo',
      parentId: null,
      agentExecutable: false,
      dueDate: new Date(2026, 11, 10),
      completedAt: null,
      theme: null,
    },
  ],
};

// Returned only when selected, so a missing relation in the store's select fails here.
const study = {
  studyConfig: {
    kindsJson: JSON.stringify([{ id: 'a', name: '科目A', passingScore: 60, maxScore: 100 }]),
  },
  studyResults: [{ id: 1, kindId: 'a', score: 62, solvedOn: '2026-12-10' }],
};
const findGoals = async ({ select }: { select: Record<string, unknown> }) => [
  {
    ...goal,
    ...Object.fromEntries(Object.entries(study).filter(([key]) => key in select)),
  },
];

mock.module('../../config/database', () => ({
  prisma: {
    project: { findMany: findGoals },
    task: { findMany: async () => [], update: write, updateMany: write },
    activityLog: {
      findMany: async () => records,
      create: async ({ data }: { data: { projectId: number; metadata: string } }) => {
        records.push(data);
        return { id: records.length };
      },
    },
    notification: { findFirst: async () => null },
  },
}));
mock.module('../../services/communication/notification-service', () => ({
  createNotification: async (params: { type: string; link?: string; message: string }) => {
    notices.push(params);
  },
  notifyTaskCompleted: noop,
  notifyAgentExecutionCompleted: noop,
  notifyApprovalRequested: noop,
  notifyAuthenticationFailure: noop,
  notifyIntakeQuestionPending: noop,
  notifyQuestionAutoAnswered: noop,
  notifyPomodoroCompleted: noop,
  notifyKnowledgeExtracted: noop,
  AUTH_FAILURE_NOTIFICATION_TITLE: 'Claude 認証切れ',
  INTAKE_QUESTION_NOTIFICATION_TITLE: '確認の質問が回答待ちです',
  INTAKE_QUESTION_NOTIFY_WINDOW_MS: 0,
}));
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
mock.module('../../services/goals/goal-stall-notice', () => ({ notifyStalledGoals: noop }));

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

describe('BehaviorScheduler goal weekly review wiring', () => {
  afterEach(() => setSystemTime());

  it('金曜の毎分処理で知らせと下書きが出る', async () => {
    await tickAt('2026-12-18T09:00:10+09:00');
    await tickAt('2026-12-18T09:01:10+09:00');
    expect(notices.filter((n) => n.type === 'goal_weekly_review')).toEqual([
      expect.objectContaining({ link: '/goals/detail?id=3' }),
    ]);
    const message = notices.find((n) => n.type === 'goal_weekly_review')?.message;
    expect(message).toEndWith('\n科目A: 直近62点（合格ライン60点）');
    expect(records).toHaveLength(1);
    expect(JSON.parse(records[0].metadata).draft.changes).toHaveLength(1);
    expect(taskWrites).toBe(0);
  });
});
