/**
 * goal-task-notice completion path tests
 *
 * Completes a task through updateTask (the PATCH /tasks/:id entry) against a
 * stateful fake prisma and checks the next-task / all-done notices.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

const noop = () => {};
const noopLogger = { info: noop, error: noop, warn: noop, debug: noop, fatal: noop };
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

const resolved = () => Promise.resolve();
mock.module('../../src/services/user-behavior-service', () => ({
  UserBehaviorService: {
    recordTaskCreated: resolved,
    recordTaskStarted: resolved,
    recordTaskCompleted: resolved,
    recordBehavior: resolved,
  },
}));

interface Created {
  type: string;
  title: string;
  link?: string;
}
const created: Created[] = [];
mock.module('../communication/notification-service', () => ({
  notifyTaskCompleted: resolved,
  createNotification: async (params: Created) => {
    created.push(params);
    return { id: created.length };
  },
  notifyAgentExecutionCompleted: resolved,
  notifyApprovalRequested: resolved,
  notifyAuthenticationFailure: resolved,
  notifyIntakeQuestionPending: resolved,
  notifyQuestionAutoAnswered: resolved,
  notifyPomodoroCompleted: resolved,
  notifyKnowledgeExtracted: resolved,
  AUTH_FAILURE_NOTIFICATION_TITLE: 'Claude 認証切れ',
  INTAKE_QUESTION_NOTIFICATION_TITLE: '確認の質問が回答待ちです',
  INTAKE_QUESTION_NOTIFY_WINDOW_MS: 0,
}));

mock.module('../scheduling/recurring-task-service', () => ({
  calculateNextOccurrence: () => null,
  setTaskRecurrence: resolved,
  removeTaskRecurrence: resolved,
  generateNextTaskInstance: resolved,
  processAllPendingRecurrences: resolved,
  onGeneratedTaskCompleted: resolved,
  getUpcomingOccurrences: () => [],
  getGeneratedTasks: resolved,
  RECURRENCE_PRESETS: {},
}));

mock.module('../task/task-create-helpers', () => ({
  createSubtask: resolved,
  createParentTask: resolved,
}));
mock.module('../communication/realtime-service', () => ({
  realtimeService: { sendTaskUpdate: noop, broadcast: noop },
  RealtimeService: class {},
}));
mock.module('../scheduling/task-calendar-sync', () => ({
  syncTaskToCalendar: resolved,
  syncCalendarToTask: resolved,
}));
mock.module('../search/search-miss-service', () => ({
  recordSearchMiss: resolved,
  getTopMissedQueries: resolved,
  getRelatedMisses: resolved,
  getMissAnalytics: resolved,
  linkTaskToMiss: resolved,
  autoLinkMatchingMisses: resolved,
  resolveSearchMissForTask: resolved,
}));
mock.module('../memory/task-knowledge-extractor', () => ({
  extractKnowledgeFromTask: resolved,
  reflectOnFailure: resolved,
  findRelatedKnowledge: resolved,
  searchCrossProjectKnowledge: resolved,
}));

const { updateTask } = await import('../task/task-mutations');

interface Row {
  id: number;
  title: string;
  status: string;
  parentId: number | null;
  projectId: number | null;
  agentExecutable: boolean;
  dueDate: Date | null;
  createdAt: Date;
  theme: null;
  subtasks: never[];
}

const row = (id: number, status = 'todo'): Row => ({
  id,
  title: `task-${id}`,
  status,
  parentId: null,
  projectId: 1,
  agentExecutable: false,
  dueDate: null,
  createdAt: new Date(2026, 11, id),
  theme: null,
  subtasks: [],
});

function fakePrisma(rows: Row[]) {
  const find = (id: number) => {
    const found = rows.find((r) => r.id === id);
    return found ? { ...found } : null;
  };
  return {
    task: {
      findUnique: async ({ where }: { where: { id: number } }) => find(where.id),
      update: async ({ where, data }: { where: { id: number }; data: { status?: string } }) => {
        const target = rows.find((r) => r.id === where.id);
        if (target && data.status) target.status = data.status;
        return find(where.id);
      },
      findMany: async () => [],
    },
    project: {
      findUnique: async () => ({ name: '応用情報', tasks: rows.map((r) => ({ ...r })) }),
    },
  };
}

/** The notice is fire-and-forget: wait for it, at most one second. */
async function waitForNotice() {
  for (let i = 0; i < 100 && created.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const complete = (rows: Row[], id: number) =>
  updateTask(fakePrisma(rows) as never, id, { status: 'done' });

describe('completing a goal task', () => {
  beforeEach(() => {
    created.length = 0;
  });

  it('completing via updateTask announces the next task', async () => {
    await complete([row(1), row(2)], 1);
    await waitForNotice();
    expect(created).toEqual([
      expect.objectContaining({
        type: 'goal_task_next',
        title: '次のタスク',
        link: '/tasks/2?showHeader=true',
      }),
    ]);
  });

  it('completing the last task announces the goal is done', async () => {
    await complete([row(1), row(2, 'done')], 1);
    await waitForNotice();
    expect(created).toEqual([
      expect.objectContaining({
        type: 'goal_task_next',
        title: 'ゴールのタスクがすべて終わりました',
        link: '/goals/detail?id=1',
      }),
    ]);
  });

  it('re-saving a done task sends nothing', async () => {
    await complete([row(1, 'done'), row(2)], 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(created).toHaveLength(0);
  });
});
