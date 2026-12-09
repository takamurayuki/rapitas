/**
 * workflow-queue.status テスト（updateStatus / cancel / updatePriority）
 *
 * retryIfPossible は workflow-queue.retry.test.ts。共通の準備は workflow-queue.test-support.ts。
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  prismaMock,
  row,
  WorkflowQueueService,
  onAutoRunWake,
  resetAutoRunWake,
  resetQueueTestState,
} from './workflow-queue.test-support';

beforeEach(() => {
  resetQueueTestState();
});

describe('WorkflowQueueService.updateStatus', () => {
  test('状態更新はテーマ選定を起こす（60秒の確認を待たない）', async () => {
    resetAutoRunWake();
    const reasons: string[] = [];
    onAutoRunWake((r) => reasons.push(r));
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.update.mockResolvedValueOnce(row({ status: 'completed' }));

    await svc.updateStatus(1, 'completed');

    expect(reasons).toEqual(['queue_changed']);
    resetAutoRunWake();
  });

  test('status=completed の場合 → completedAt を設定すること', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.update.mockResolvedValueOnce(row({ status: 'completed' }));

    await svc.updateStatus(1, 'completed');

    const [callArgs] = prismaMock.workflowQueueItem.update.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(callArgs.data.status).toBe('completed');
    expect(callArgs.data.completedAt).toBeInstanceOf(Date);
  });

  test('status=failed の場合 → completedAt を設定すること', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.update.mockResolvedValueOnce(row({ status: 'failed' }));

    await svc.updateStatus(1, 'failed');

    const [callArgs] = prismaMock.workflowQueueItem.update.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(callArgs.data.completedAt).toBeInstanceOf(Date);
  });

  test('status=cancelled の場合 → completedAt を設定すること', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.update.mockResolvedValueOnce(row({ status: 'cancelled' }));

    await svc.updateStatus(1, 'cancelled');

    const [callArgs] = prismaMock.workflowQueueItem.update.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(callArgs.data.completedAt).toBeInstanceOf(Date);
  });

  test('status=running の場合 → completedAt を設定しないこと', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.update.mockResolvedValueOnce(row({ status: 'running' }));

    await svc.updateStatus(1, 'running');

    const [callArgs] = prismaMock.workflowQueueItem.update.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(callArgs.data.completedAt).toBeUndefined();
  });

  test('extra フィールドが truthy な場合のみ data に含めること', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.update.mockResolvedValueOnce(row());

    await svc.updateStatus(1, 'in_progress', {
      currentPhase: 'plan_created',
      errorMessage: '',
      result: undefined,
    });

    const [callArgs] = prismaMock.workflowQueueItem.update.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(callArgs.data.currentPhase).toBe('plan_created');
    // Empty-string errorMessage is falsy — the `if (extra?.errorMessage)` guard
    // intentionally skips it rather than overwriting with a blank value.
    expect(callArgs.data.errorMessage).toBeUndefined();
    expect(callArgs.data.result).toBeUndefined();
  });

  test('extra が未指定の場合 → status のみ渡すこと', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.update.mockResolvedValueOnce(row());

    await svc.updateStatus(1, 'queued');

    expect(prismaMock.workflowQueueItem.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { status: 'queued' },
    });
  });
});

describe('WorkflowQueueService.cancel', () => {
  test('status を cancelled に更新すること', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.update.mockResolvedValueOnce(row({ status: 'cancelled' }));

    const result = await svc.cancel(1);

    expect(prismaMock.workflowQueueItem.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { status: 'cancelled', completedAt: expect.any(Date) },
    });
    expect(result.status).toBe('cancelled');
  });
});

describe('WorkflowQueueService.updatePriority', () => {
  test('負の値は 0 にクランプすること', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.update.mockResolvedValueOnce(row({ priority: 0 }));

    await svc.updatePriority(1, -10);

    expect(prismaMock.workflowQueueItem.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { priority: 0 },
    });
  });

  test('100 を超える値は 100 にクランプすること', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.update.mockResolvedValueOnce(row({ priority: 100 }));

    await svc.updatePriority(1, 500);

    expect(prismaMock.workflowQueueItem.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { priority: 100 },
    });
  });

  test('範囲内の値はそのまま渡すこと', async () => {
    const svc = new WorkflowQueueService();
    prismaMock.workflowQueueItem.update.mockResolvedValueOnce(row({ priority: 42 }));

    await svc.updatePriority(1, 42);

    expect(prismaMock.workflowQueueItem.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { priority: 42 },
    });
  });
});
