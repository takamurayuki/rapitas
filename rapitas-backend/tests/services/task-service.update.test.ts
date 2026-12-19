/**
 * Task Service テスト（updateTask）
 * task-service.ts の更新ロジックのユニットテスト
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import {
  mockPrisma,
  resetAllMocks,
  taskService,
  UserBehaviorService,
} from './task-service.test-support';

const { updateTask } = taskService;

// ============ updateTask ============

describe('updateTask', () => {
  beforeEach(resetAllMocks);

  test('タスクを更新すること', async () => {
    const currentTask = { status: 'todo', parentId: null };
    const updatedTask = { id: 1, title: 'Updated', status: 'todo', themeId: 1, parentId: null };
    mockPrisma.task.findUnique
      .mockResolvedValueOnce(currentTask) // current state fetch
      .mockResolvedValueOnce(updatedTask); // updated state fetch

    const result = await updateTask(mockPrisma as never, 1, { title: 'Updated' });

    expect(result).toEqual(updatedTask);
    expect(mockPrisma.task.update).toHaveBeenCalled();
  });

  test.each(['done', 'cancelled'])(
    '%s への変更時、同一 $transaction 内で currentTaskId を CAS 解放すること',
    async (status) => {
      const currentTask = { status: 'in-progress', parentId: null };
      const updatedTask = { id: 1, title: 'Task', status, themeId: 1, parentId: null };
      mockPrisma.task.findUnique
        .mockResolvedValueOnce(currentTask)
        .mockResolvedValueOnce(updatedTask);

      await updateTask(mockPrisma as never, 1, { status });

      expect(mockPrisma.themeAutoRun.updateMany).toHaveBeenCalledWith({
        where: { currentTaskId: 1 },
        data: { currentTaskId: null },
      });
      // A cancelled task closes its question in a follow-up transaction (task 1928), so the
      // batch is not necessarily the last call.
      const batches = mockPrisma.$transaction.mock.calls.map((c) => c[0]).filter(Array.isArray);
      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(2);
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(status === 'cancelled' ? 2 : 1);
    },
  );

  test('進行中への変更では currentTaskId を解放しないこと', async () => {
    mockPrisma.task.findUnique
      .mockResolvedValueOnce({ status: 'todo', parentId: null })
      .mockResolvedValueOnce({ id: 1, title: 'Task', status: 'in-progress', parentId: null });

    await updateTask(mockPrisma as never, 1, { status: 'in-progress' });

    expect(mockPrisma.themeAutoRun.updateMany).not.toHaveBeenCalled();
  });

  test('進行中への変更時にstartedAtを設定すること', async () => {
    const currentTask = { status: 'todo', parentId: null };
    const updatedTask = { id: 1, title: 'Task', status: 'in-progress', themeId: 1, parentId: null };
    mockPrisma.task.findUnique
      .mockResolvedValueOnce(currentTask)
      .mockResolvedValueOnce(updatedTask);

    await updateTask(mockPrisma as never, 1, { status: 'in-progress' });

    const updateCall = mockPrisma.task.update.mock.calls[0]![0] as {
      data: { startedAt?: Date };
    };
    expect(updateCall.data.startedAt).toBeInstanceOf(Date);
  });

  test('ラベルを更新すること', async () => {
    const currentTask = { status: 'todo', parentId: null };
    const updatedTask = { id: 1, title: 'Task', status: 'todo', themeId: 1, parentId: null };
    mockPrisma.task.findUnique
      .mockResolvedValueOnce(currentTask)
      .mockResolvedValueOnce(updatedTask);

    await updateTask(mockPrisma as never, 1, { labelIds: [2, 3] });

    expect(mockPrisma.taskLabel.deleteMany).toHaveBeenCalledWith({
      where: { taskId: 1 },
    });
    expect(mockPrisma.taskLabel.createMany).toHaveBeenCalledWith({
      data: [
        { taskId: 1, labelId: 2 },
        { taskId: 1, labelId: 3 },
      ],
    });
  });

  test('存在しないタスクの更新でエラーすること', async () => {
    mockPrisma.task.findUnique.mockResolvedValue(null);

    await expect(updateTask(mockPrisma as never, 999, { title: 'Updated' })).rejects.toThrow(
      '見つかりません',
    );
  });

  test('完了時に行動記録と通知をトリガーすること', async () => {
    const currentTask = { status: 'in-progress', parentId: null };
    const updatedTask = { id: 1, title: 'Task', status: 'done', themeId: 1, parentId: null };
    mockPrisma.task.findUnique
      .mockResolvedValueOnce(currentTask)
      .mockResolvedValueOnce(updatedTask);

    await updateTask(mockPrisma as never, 1, { status: 'done' });

    expect(UserBehaviorService.recordTaskCompleted).toHaveBeenCalledWith(1, updatedTask);
  });

  test('サブタスクの行動記録をスキップすること', async () => {
    // Reset the specific mock to ensure clean state
    (UserBehaviorService.recordTaskCompleted as ReturnType<typeof mock>).mockClear();

    const currentTask = { status: 'todo', parentId: 5 }; // has parent
    const updatedTask = { id: 2, title: 'Sub', status: 'done', themeId: 1, parentId: 5 };
    mockPrisma.task.findUnique
      .mockResolvedValueOnce(currentTask)
      .mockResolvedValueOnce(updatedTask);

    await updateTask(mockPrisma as never, 2, { status: 'done' });

    expect(UserBehaviorService.recordTaskCompleted).not.toHaveBeenCalled();
  });

  test('存在しないタスクでエラーをスローすること', async () => {
    // Simulate findUnique returning null
    mockPrisma.task.findUnique.mockResolvedValueOnce(null);

    // Verify updateTask throws an appropriate error
    await expect(updateTask(mockPrisma as never, 999, { title: 'Updated' })).rejects.toThrow(
      'タスク(ID: 999)が見つかりません',
    );

    // Verify update and other operations were not called
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
  });
});
