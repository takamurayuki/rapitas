/**
 * workflow-queue.enqueue テスト
 *
 * enqueue() の重複検査・テーマ選定の起動・既定値・明示指定。共通の準備は workflow-queue.test-support.ts。
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  prismaMock,
  row,
  WorkflowQueueService,
  resolveTaskWorkflowStateMock,
  onAutoRunWake,
  resetAutoRunWake,
  resetQueueTestState,
} from './workflow-queue.test-support';

beforeEach(() => {
  resetQueueTestState();
});

describe('WorkflowQueueService.enqueue', () => {
  test('タスクが存在しない場合 → エラーを投げ、重複チェックを行わないこと', async () => {
    const svc = new WorkflowQueueService();
    resolveTaskWorkflowStateMock.mockResolvedValueOnce(null);

    await expect(svc.enqueue({ taskId: 999 })).rejects.toThrow('Task 999 not found');
    expect(prismaMock.workflowQueueItem.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.workflowQueueItem.create).not.toHaveBeenCalled();
  });

  test('同一タスクが既にキューにある場合 → status を含むエラーを投げること', async () => {
    const svc = new WorkflowQueueService();
    resolveTaskWorkflowStateMock.mockResolvedValueOnce({
      id: 10,
      status: 'in-progress',
      workflowStatus: 'draft',
      workflowMode: 'standard',
      parentId: null,
    });
    prismaMock.workflowQueueItem.findFirst.mockResolvedValueOnce(row({ status: 'running' }));

    await expect(svc.enqueue({ taskId: 10 })).rejects.toThrow(
      'Task 10 is already in the queue (status: running)',
    );
    expect(prismaMock.workflowQueueItem.create).not.toHaveBeenCalled();
  });

  test('enqueue 成功はテーマ選定を起こし、重複エラーでは起こさない', async () => {
    resetAutoRunWake();
    const reasons: string[] = [];
    onAutoRunWake((r) => reasons.push(r));
    const svc = new WorkflowQueueService();
    resolveTaskWorkflowStateMock.mockResolvedValueOnce({
      id: 10,
      status: 'in-progress',
      workflowStatus: 'research_done',
      workflowMode: 'standard',
      parentId: null,
    });
    prismaMock.workflowQueueItem.findFirst.mockResolvedValueOnce(row({ status: 'running' }));
    await expect(svc.enqueue({ taskId: 10 })).rejects.toThrow();
    expect(reasons).toEqual([]);

    resolveTaskWorkflowStateMock.mockResolvedValueOnce({
      id: 10,
      status: 'in-progress',
      workflowStatus: 'research_done',
      workflowMode: 'standard',
      parentId: null,
    });
    prismaMock.workflowQueueItem.create.mockResolvedValueOnce(
      row({ currentPhase: 'research_done' }),
    );
    await svc.enqueue({ taskId: 10 });
    expect(reasons).toEqual(['queue_changed']);
    resetAutoRunWake();
  });

  test('正常系 → デフォルト priority=50, dependencies=[] で作成すること', async () => {
    const svc = new WorkflowQueueService();
    resolveTaskWorkflowStateMock.mockResolvedValueOnce({
      id: 10,
      status: 'in-progress',
      workflowStatus: 'research_done',
      workflowMode: 'standard',
      parentId: null,
    });
    prismaMock.workflowQueueItem.create.mockResolvedValueOnce(
      row({ currentPhase: 'research_done' }),
    );

    const result = await svc.enqueue({ taskId: 10 });

    expect(prismaMock.workflowQueueItem.create).toHaveBeenCalledWith({
      data: {
        taskId: 10,
        orchestraSessionId: null,
        themeId: null,
        priority: 50,
        status: 'queued',
        currentPhase: 'research_done',
        dependencies: '[]',
      },
    });
    expect(result.priority).toBe(50);
    expect(result.dependencies).toEqual([]);
  });

  test('不正な workflowStatus は narrowWorkflowStatus のフォールバック(draft)になること', async () => {
    const svc = new WorkflowQueueService();
    resolveTaskWorkflowStateMock.mockResolvedValueOnce({
      id: 10,
      status: 'in-progress',
      workflowStatus: 'not-a-real-status',
      workflowMode: 'standard',
      parentId: null,
    });
    prismaMock.workflowQueueItem.create.mockResolvedValueOnce(row());

    await svc.enqueue({ taskId: 10 });

    const [callArgs] = prismaMock.workflowQueueItem.create.mock.calls[0] as [
      { data: { currentPhase: string } },
    ];
    expect(callArgs.data.currentPhase).toBe('draft');
  });

  test('priority/dependencies/orchestraSessionId/themeId を明示指定した場合 → そのまま渡すこと', async () => {
    const svc = new WorkflowQueueService();
    resolveTaskWorkflowStateMock.mockResolvedValueOnce({
      id: 10,
      status: 'in-progress',
      workflowStatus: 'draft',
      workflowMode: 'standard',
      parentId: null,
    });
    prismaMock.workflowQueueItem.create.mockResolvedValueOnce(row());

    await svc.enqueue({
      taskId: 10,
      priority: 80,
      dependencies: [1, 2],
      orchestraSessionId: 5,
      themeId: 3,
    });

    expect(prismaMock.workflowQueueItem.findFirst).toHaveBeenCalledWith({
      where: {
        taskId: 10,
        orchestraSessionId: 5,
        status: { in: ['queued', 'running', 'waiting_approval'] },
      },
    });
    const [callArgs] = prismaMock.workflowQueueItem.create.mock.calls[0] as [
      {
        data: {
          priority: number;
          dependencies: string;
          orchestraSessionId: number;
          themeId: number;
        };
      },
    ];
    expect(callArgs.data.priority).toBe(80);
    expect(callArgs.data.dependencies).toBe('[1,2]');
    expect(callArgs.data.orchestraSessionId).toBe(5);
    expect(callArgs.data.themeId).toBe(3);
  });
});
