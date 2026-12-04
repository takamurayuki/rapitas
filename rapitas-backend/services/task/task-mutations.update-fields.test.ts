/**
 * task-mutations ユニットテスト（updateTask: フィールド更新ロジック）
 *
 * updateTask のフィールドマッピング・ストリーク記録・タスク未検出エラーを検証する。
 * 競合・ブロック・完了条件の書き込みガードは task-mutations.update-guards.test.ts に、
 * ラベル更新・actualHours再計算は task-mutations.update-misc.test.ts に、
 * 副作用系（通知・SSE・サブタスク完了連携）は task-mutations.update-effects.test.ts /
 * task-mutations.update-broadcast.test.ts に分割している（300行制限のため）。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

// HACK(agent): bun:test の mock.module はプロセスグローバルなため、
// 全エクスポートをミラーしないとバレルが "export not found" をスローする。
const noopLogger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
  fatal: () => {},
};
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

mock.module('../../src/services/user-behavior-service', () => ({
  UserBehaviorService: {
    recordTaskCreated: mock(() => Promise.resolve()),
    recordTaskStarted: mock(() => Promise.resolve()),
    recordTaskCompleted: mock(() => Promise.resolve()),
    recordBehavior: mock(() => Promise.resolve()),
  },
}));

mock.module('../communication/notification-service', () => ({
  notifyTaskCompleted: mock(() => Promise.resolve()),
  createNotification: mock(() => Promise.resolve({ id: 1 })),
  notifyAgentExecutionCompleted: mock(() => Promise.resolve()),
  notifyApprovalRequested: mock(() => Promise.resolve()),
  notifyAuthenticationFailure: mock(() => Promise.resolve()),
  notifyPomodoroCompleted: mock(() => Promise.resolve()),
  AUTH_FAILURE_NOTIFICATION_TITLE: 'Claude 認証切れ',
}));

mock.module('../scheduling/recurring-task-service', () => ({
  calculateNextOccurrence: mock(() => null),
  setTaskRecurrence: mock(() => Promise.resolve({})),
  removeTaskRecurrence: mock(() => Promise.resolve({})),
  generateNextTaskInstance: mock(() => Promise.resolve(null)),
  processAllPendingRecurrences: mock(() => Promise.resolve([])),
  onGeneratedTaskCompleted: mock(() => Promise.resolve()),
  getUpcomingOccurrences: mock(() => []),
  getGeneratedTasks: mock(() => Promise.resolve([])),
  RECURRENCE_PRESETS: {},
}));

mock.module('./task-create-helpers', () => ({
  createSubtask: mock(() => Promise.resolve(null)),
  createParentTask: mock(() => Promise.resolve(null)),
}));

mock.module('../communication/realtime-service', () => ({
  realtimeService: { sendTaskUpdate: mock(() => {}), broadcast: mock(() => {}) },
  RealtimeService: class {},
}));

mock.module('../scheduling/task-calendar-sync', () => ({
  syncTaskToCalendar: mock(() => Promise.resolve()),
  syncCalendarToTask: mock(() => Promise.resolve()),
}));

mock.module('../search/search-miss-service', () => ({
  recordSearchMiss: mock(() => Promise.resolve()),
  getTopMissedQueries: mock(() => Promise.resolve([])),
  getRelatedMisses: mock(() => Promise.resolve([])),
  getMissAnalytics: mock(() => Promise.resolve({})),
  linkTaskToMiss: mock(() => Promise.resolve()),
  autoLinkMatchingMisses: mock(() => Promise.resolve()),
  resolveSearchMissForTask: mock(() => Promise.resolve()),
}));

mock.module('../workflow/subtask-completion-handler', () => ({
  isSubtaskFinished: mock(() => false),
  isSubtaskFailed: mock(() => false),
  isSubtaskPassed: mock(() => false),
  isParentFinalizable: mock(() => false),
  onSubtaskCompleted: mock(() => Promise.resolve()),
}));

mock.module('../memory/task-knowledge-extractor', () => ({
  extractKnowledgeFromTask: mock(() => Promise.resolve([])),
  reflectOnFailure: mock(() => Promise.resolve([])),
  findRelatedKnowledge: mock(() => Promise.resolve([])),
  searchCrossProjectKnowledge: mock(() => Promise.resolve([])),
}));

const { updateTask } = await import('./task-mutations');

function createMockPrisma() {
  return {
    task: {
      findUnique: mock(() => Promise.resolve(null)) as ReturnType<typeof mock>,
      update: mock(() => Promise.resolve({})) as ReturnType<typeof mock>,
      updateMany: mock(() => Promise.resolve({ count: 1 })) as ReturnType<typeof mock>,
      findMany: mock(() => Promise.resolve([])) as ReturnType<typeof mock>,
    },
    taskLabel: {
      deleteMany: mock(() => Promise.resolve({ count: 0 })) as ReturnType<typeof mock>,
      createMany: mock(() => Promise.resolve({ count: 0 })) as ReturnType<typeof mock>,
    },
    activityLog: {
      create: mock(() => Promise.resolve({})) as ReturnType<typeof mock>,
    },
  };
}

let mockPrisma = createMockPrisma();

/** Queues the two sequential `task.findUnique` calls (current-state fetch, then post-update fetch). */
function setupFindUnique(
  current: Record<string, unknown> | null,
  updated: Record<string, unknown> | null,
) {
  mockPrisma.task.findUnique.mockResolvedValueOnce(current).mockResolvedValueOnce(updated);
}

beforeEach(() => {
  mockPrisma = createMockPrisma();
});

describe('updateTask — タスク未検出', () => {
  test('currentTask が存在しない場合、エラーをスローすること', async () => {
    mockPrisma.task.findUnique.mockResolvedValueOnce(null);

    await expect(updateTask(mockPrisma as never, 999, { title: 'X' })).rejects.toThrow(
      'タスク(ID: 999)が見つかりません',
    );
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
  });
});

describe('updateTask — フィールドマッピング', () => {
  test('未定義フィールドは update data に含めないこと', async () => {
    setupFindUnique({ status: 'todo', parentId: null }, { id: 1, status: 'todo', parentId: null });

    await updateTask(mockPrisma as never, 1, {});

    const call = mockPrisma.task.update.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(Object.keys(call.data)).toEqual([]);
  });

  test('themeId=0（falsy値）でも update data に含めること', async () => {
    setupFindUnique({ status: 'todo', parentId: null }, { id: 1, status: 'todo', parentId: null });

    await updateTask(mockPrisma as never, 1, { themeId: 0 });

    const call = mockPrisma.task.update.mock.calls[0]![0] as { data: { themeId?: number } };
    expect(call.data.themeId).toBe(0);
  });

  test('estimatedHours=0 でも update data に含めること', async () => {
    setupFindUnique({ status: 'todo', parentId: null }, { id: 1, status: 'todo', parentId: null });

    await updateTask(mockPrisma as never, 1, { estimatedHours: 0 });

    const call = mockPrisma.task.update.mock.calls[0]![0] as { data: { estimatedHours?: number } };
    expect(call.data.estimatedHours).toBe(0);
  });

  test('estimatedHours=null（クリア）でも update data に含めること', async () => {
    setupFindUnique({ status: 'todo', parentId: null }, { id: 1, status: 'todo', parentId: null });

    await updateTask(mockPrisma as never, 1, { estimatedHours: null });

    const call = mockPrisma.task.update.mock.calls[0]![0] as {
      data: { estimatedHours?: number | null };
    };
    expect(call.data.estimatedHours).toBeNull();
  });

  test('dueDate が文字列の場合、Date に変換すること', async () => {
    setupFindUnique({ status: 'todo', parentId: null }, { id: 1, status: 'todo', parentId: null });

    await updateTask(mockPrisma as never, 1, { dueDate: '2026-01-01' });

    const call = mockPrisma.task.update.mock.calls[0]![0] as { data: { dueDate?: Date } };
    expect(call.data.dueDate).toBeInstanceOf(Date);
  });

  test('dueDate=null の場合、null をセットすること', async () => {
    setupFindUnique({ status: 'todo', parentId: null }, { id: 1, status: 'todo', parentId: null });

    await updateTask(mockPrisma as never, 1, { dueDate: null });

    const call = mockPrisma.task.update.mock.calls[0]![0] as { data: { dueDate?: Date | null } };
    expect(call.data.dueDate).toBeNull();
  });

  test('status=done かつ workflowStatus が completed 以外の場合、workflowStatus を completed にすること', async () => {
    setupFindUnique(
      { status: 'in-progress', parentId: null, workflowStatus: 'in_progress' },
      { id: 1, status: 'done', parentId: null },
    );

    await updateTask(mockPrisma as never, 1, { status: 'done' });

    const call = mockPrisma.task.update.mock.calls[0]![0] as { data: { workflowStatus?: string } };
    expect(call.data.workflowStatus).toBe('completed');
  });

  test('workflowStatus が既に completed の場合、更新しないこと', async () => {
    setupFindUnique(
      { status: 'in-progress', parentId: null, workflowStatus: 'completed' },
      { id: 1, status: 'done', parentId: null },
    );

    await updateTask(mockPrisma as never, 1, { status: 'done' });

    const call = mockPrisma.task.update.mock.calls[0]![0] as { data: { workflowStatus?: string } };
    expect(call.data.workflowStatus).toBeUndefined();
  });

  test('workflowStatus が未設定（通常タスク）の場合、workflowStatus を触らないこと', async () => {
    setupFindUnique(
      { status: 'in-progress', parentId: null, workflowStatus: null },
      { id: 1, status: 'done', parentId: null },
    );

    await updateTask(mockPrisma as never, 1, { status: 'done' });

    const call = mockPrisma.task.update.mock.calls[0]![0] as { data: { workflowStatus?: string } };
    expect(call.data.workflowStatus).toBeUndefined();
  });

  test('status=in-progress かつ現在 in-progress でない場合、startedAt を設定すること', async () => {
    setupFindUnique(
      { status: 'todo', parentId: null },
      { id: 1, status: 'in-progress', parentId: null },
    );

    await updateTask(mockPrisma as never, 1, { status: 'in-progress' });

    const call = mockPrisma.task.update.mock.calls[0]![0] as { data: { startedAt?: Date } };
    expect(call.data.startedAt).toBeInstanceOf(Date);
  });

  test('既に in-progress の場合、startedAt を再設定しないこと', async () => {
    setupFindUnique(
      { status: 'in-progress', parentId: null },
      { id: 1, status: 'in-progress', parentId: null },
    );

    await updateTask(mockPrisma as never, 1, { status: 'in-progress' });

    const call = mockPrisma.task.update.mock.calls[0]![0] as { data: { startedAt?: Date } };
    expect(call.data.startedAt).toBeUndefined();
  });

  test('isProtected=false（falsy値）でも update data に含めること', async () => {
    setupFindUnique({ status: 'todo', parentId: null }, { id: 1, status: 'todo', parentId: null });

    await updateTask(mockPrisma as never, 1, { isProtected: false });

    const call = mockPrisma.task.update.mock.calls[0]![0] as { data: { isProtected?: boolean } };
    expect(call.data.isProtected).toBe(false);
  });

  test('autoRunExcluded=false（falsy値）でも update data に含めること', async () => {
    setupFindUnique({ status: 'todo', parentId: null }, { id: 1, status: 'todo', parentId: null });

    await updateTask(mockPrisma as never, 1, { autoRunExcluded: false });

    const call = mockPrisma.task.update.mock.calls[0]![0] as {
      data: { autoRunExcluded?: boolean };
    };
    expect(call.data.autoRunExcluded).toBe(false);
  });

  test('autoRunExcluded=true を update data に反映すること', async () => {
    setupFindUnique({ status: 'todo', parentId: null }, { id: 1, status: 'todo', parentId: null });

    await updateTask(mockPrisma as never, 1, { autoRunExcluded: true });

    const call = mockPrisma.task.update.mock.calls[0]![0] as {
      data: { autoRunExcluded?: boolean };
    };
    expect(call.data.autoRunExcluded).toBe(true);
  });

  test('明示した autoRunExcluded は受付箱の失効記録と同じトランザクションで書く (#1537)', async () => {
    setupFindUnique({ status: 'todo', parentId: null }, { id: 1, status: 'todo', parentId: null });
    const create = mock((args: unknown) => ({ op: 'create', args }));
    const tx = mock(async (ops: unknown[]) => ops);
    const db = {
      ...mockPrisma,
      assistantAction: { findMany: mock(async () => []), create },
      $transaction: tx,
    };
    await updateTask(db as never, 1, { autoRunExcluded: true });
    expect(tx).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    const data = (
      create.mock.calls[0]![0] as { data: { capabilityId: string; resultJson: string } }
    ).data;
    expect(data.capabilityId).toBe('decision-inbox.invalidate');
    expect(JSON.parse(data.resultJson)).toMatchObject({ value: true, source: 'PATCH /tasks/:id' });
  });

  test('autoRunExcluded を省略した更新は失効記録を書かない (#1537)', async () => {
    setupFindUnique({ status: 'todo', parentId: null }, { id: 1, status: 'todo', parentId: null });
    const create = mock(() => ({}));
    const db = { ...mockPrisma, assistantAction: { findMany: mock(async () => []), create } };
    await updateTask(db as never, 1, { title: 'x' });
    expect(create).not.toHaveBeenCalled();
  });
});
