/**
 * behavior-scheduler goal-task-notice wiring test
 *
 * Runs the real due-date check and its Prisma store from the minute tick,
 * against a fake database: from 9:00 on, one notice and one record per task.
 */
import { describe, it, expect, mock, beforeEach, afterEach, setSystemTime } from 'bun:test';

const noop = async () => undefined;

const activity: Array<{ id: number; taskId: number; action: string }> = [];
const notices: Array<{ type: string; link?: string }> = [];
let dueQueries: unknown[] = [];
const dueTask = {
  id: 7,
  title: '過去問',
  status: 'todo',
  parentId: null,
  projectId: 3,
  agentExecutable: false,
  dueDate: new Date(2026, 11, 24),
  createdAt: new Date(2026, 11, 1),
  theme: null,
  subtasks: [],
};

mock.module('../../config/database', () => ({
  prisma: {
    task: {
      findMany: async (args: unknown) => {
        dueQueries.push(args);
        return [dueTask];
      },
    },
    activityLog: {
      findFirst: async ({ where }: { where: { taskId: number; action: string } }) =>
        activity.find((a) => a.taskId === where.taskId && a.action === where.action) ?? null,
      create: async ({ data }: { data: { taskId: number; action: string } }) => {
        const entry = { id: activity.length + 1, ...data };
        activity.push(entry);
        return entry;
      },
    },
    notification: { findFirst: async () => null },
  },
}));
mock.module('../../services/communication/notification-service', () => ({
  createNotification: async (params: { type: string; link?: string }) => {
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

describe('BehaviorScheduler goal task notice wiring', () => {
  beforeEach(() => {
    activity.length = 0;
    notices.length = 0;
    dueQueries = [];
  });
  afterEach(() => setSystemTime());

  it('two ticks after 9 create one due notice', async () => {
    await tickAt('2026-12-23T09:00:10');
    await tickAt('2026-12-23T10:31:10');
    expect(dueQueries).toHaveLength(2);
    expect(notices).toEqual([
      expect.objectContaining({ type: 'goal_task_due', link: '/tasks/7?showHeader=true' }),
    ]);
    expect(activity).toEqual([
      expect.objectContaining({ taskId: 7, action: 'goal_task_due_eve_notified' }),
    ]);
    expect(dueQueries[0]).toMatchObject({
      where: {
        parentId: null,
        projectId: { not: null },
        status: { notIn: ['done', 'cancelled'] },
        dueDate: { gte: new Date(2026, 11, 23), lt: new Date(2026, 11, 25) },
      },
    });
  });

  it('does nothing before 9', async () => {
    await tickAt('2026-12-23T08:59:10');
    expect(dueQueries).toHaveLength(0);
    expect(notices).toHaveLength(0);
  });

  it('checks on a later tick when the 9:00 one was missed', async () => {
    await tickAt('2026-12-23T23:15:10');
    expect(notices).toHaveLength(1);
  });
});
