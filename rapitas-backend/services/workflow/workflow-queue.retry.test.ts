/**
 * workflow-queue.retry テスト（retryIfPossible）
 *
 * 再試行の上限・外部停止の尊重・停止競合。共通の準備は workflow-queue.test-support.ts。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import {
  prismaMock,
  row,
  WorkflowQueueService,
  resetQueueTestState,
} from './workflow-queue.test-support';

beforeEach(() => {
  resetQueueTestState();
});

describe('WorkflowQueueService.retryIfPossible', () => {
  test('アイテムが存在しない場合 → false を返すこと', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.findUnique.mockResolvedValueOnce(null);

    const result = await svc.retryIfPossible(1);

    expect(result).toBe(false);
    expect(prismaMock.workflowQueueItem.update).not.toHaveBeenCalled();
  });

  test.each(['cancelled', 'completed'])(
    'status=%s の場合 → false を返し更新しないこと（外部停止の尊重）',
    async (status) => {
      const svc = new WorkflowQueueService();
      prismaMock.workflowQueueItem.findUnique.mockResolvedValueOnce(
        row({ status, retryCount: 0, maxRetries: 3 }),
      );

      const result = await svc.retryIfPossible(1);

      expect(result).toBe(false);
      expect(prismaMock.workflowQueueItem.update).not.toHaveBeenCalled();
    },
  );

  test.each([
    {
      name: 'reason 指定あり → 元の理由を含めて failed にすること',
      retryCount: 3,
      maxRetries: 3,
      reason: 'agent crashed',
      expectedMessage: 'Max retries (3) exceeded — last error: agent crashed',
    },
    {
      name: 'reason 未指定 → 汎用メッセージで failed にすること',
      retryCount: 5,
      maxRetries: 5,
      reason: undefined,
      expectedMessage: 'Max retries (5) exceeded',
    },
  ])(
    'retryCount >= maxRetries かつ $name',
    async ({ retryCount, maxRetries, reason, expectedMessage }) => {
      const svc = new WorkflowQueueService();
      prismaMock.workflowQueueItem.findUnique.mockResolvedValueOnce(
        row({ status: 'running', retryCount, maxRetries }),
      );
      prismaMock.workflowQueueItem.update.mockResolvedValueOnce(row({ status: 'failed' }));

      const result = await svc.retryIfPossible(1, reason);

      expect(result).toBe(false);
      const [callArgs] = prismaMock.workflowQueueItem.update.mock.calls[0] as [
        { data: { status: string; errorMessage: string } },
      ];
      expect(callArgs.data.status).toBe('failed');
      expect(callArgs.data.errorMessage).toBe(expectedMessage);
    },
  );

  test('retryCount < maxRetries の場合 → queued に戻し retryCount を +1 すること', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.findUnique.mockResolvedValueOnce(
      row({ status: 'running', retryCount: 1, maxRetries: 3 }),
    );

    const result = await svc.retryIfPossible(1, 'transient error');

    expect(result).toBe(true);
    expect(prismaMock.workflowQueueItem.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: {
        status: 'queued',
        retryCount: 2,
        startedAt: null,
        errorMessage: 'transient error',
      },
    });
  });

  test('reason 未指定で再試行する場合 → errorMessage は null にすること', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.findUnique.mockResolvedValueOnce(
      row({ status: 'running', retryCount: 0, maxRetries: 3 }),
    );

    await svc.retryIfPossible(1);

    const [callArgs] = prismaMock.workflowQueueItem.update.mock.calls[0] as [
      { data: { errorMessage: string | null } },
    ];
    expect(callArgs.data.errorMessage).toBeNull();
  });

  test('停止競合: task-budget が spendUnknown を返しても、ユーザー停止(cancelled)されたitemは蘇生しないこと', async () => {
    // Two independent stop signals must not interfere: an unrelated DB read
    // failure (task-budget's spend lookup) resolving to spendUnknown must not
    // change how the ALREADY-cancelled queue item is treated. The item's own
    // 'cancelled' status is the only guard retryIfPossible consults.
    mock.module('../../config/database', () => ({
      prisma: { agentExecution: { findMany: () => Promise.reject(new Error('db down')) } },
      ensureDatabaseConnection: () => Promise.resolve(),
    }));
    const { resolveTaskBudgetCap } = await import('./task-budget');

    const budget = await resolveTaskBudgetCap(10);
    expect(budget.spendUnknown).toBe(true);

    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.findUnique.mockResolvedValueOnce(
      row({ status: 'cancelled', retryCount: 0, maxRetries: 3 }),
    );

    const result = await svc.retryIfPossible(1);

    expect(result).toBe(false);
    expect(prismaMock.workflowQueueItem.update).not.toHaveBeenCalled();
  });
});
