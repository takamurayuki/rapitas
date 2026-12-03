import { expectTaskSlotRelease } from './theme-auto-run-scheduler.test-support';
import {
  mockStopTaskTreeAgents,
  mockResumeTransition,
} from './theme-auto-run-scheduler.test-support.collaborator-mocks';
/**
 * theme-auto-run-scheduler.advance-terminal.test
 *
 * Covers advanceTheme() once the current task resolves: the completed/failed
 * terminal-item resolution, the "awaiting a user answer" hold, the confirmed-
 * vanished task, the vanished-queue-item re-enqueue recovery path, and the
 * resumed-tenure hang checks. Split out of
 * theme-auto-run-scheduler.advance-active.test.ts (task 1736, 500-line limit).
 */
import { describe, it, expect, beforeEach, mock } from 'bun:test';
import {
  ThemeAutoRunScheduler,
  internal,
  resetSchedulerSingleton,
  resetAllMocks,
  TEST_MAX_TASK_WALL_MS,
  mockIsAwaitingUserAnswer,
  mockHasLiveExecution,
  mockNotifyAwaitingUserAnswer,
  mockNotifyHangBackstop,
  mockTaskUpdate,
  mockRevertChanges,
  mockResolveTaskWorkingDirectory,
  mockTransitionCount,
  mockOnTaskFailed,
  mockNotifyTaskSkipped,
  mockNotifyTaskVanished,
  mockGetThemeActiveQueueItems,
  mockQueueItemFindFirst,
  mockResolveTaskWorkflowState,
  mockEnqueue,
  mockSetCurrentTask,
} from './theme-auto-run-scheduler.test-support';

// Task 1736: the approval hand-back is its own module (pinned in
// auto-run-release-awaiting-approval.test.ts); here it answers "not handled" by default so the
// legacy paths below are exercised. bun mock.module must mirror every export.
const mockReleaseAwaitingApprovalSlot = mock(async () => false);
mock.module('./auto-run-release-awaiting-approval', () => ({
  PLAN_APPROVAL_SLOT_RELEASED_CAUSE: 'plan_approval_slot_released',
  releaseAwaitingApprovalSlot: mockReleaseAwaitingApprovalSlot,
  parkApprovalWait: async () => 'not_waiting',
}));

let scheduler: ThemeAutoRunScheduler;

/** ISO timestamp old enough to trip the hang backstop (MAX_TASK_WALL_MS + margin). */
function staleLastRunAt(): string {
  return new Date(Date.now() - TEST_MAX_TASK_WALL_MS - 500).toISOString();
}

/** ISO timestamp fresh enough to stay under the hang backstop. */
function freshLastRunAt(): string {
  return new Date().toISOString();
}

beforeEach(() => {
  resetAllMocks();
  mockReleaseAwaitingApprovalSlot.mockReset().mockResolvedValue(false);
  mockResumeTransition.mockReset().mockResolvedValue(null);
  mockStopTaskTreeAgents.mockClear();
  resetSchedulerSingleton();
  scheduler = ThemeAutoRunScheduler.getInstance();
  // Default: no active queue item and no terminal item, so tests that only
  // care about the hang backstop don't fall through into the vanished-item
  // re-enqueue path.
  mockGetThemeActiveQueueItems.mockResolvedValue([]);
});

describe('advanceTheme — terminal resolution: completed', () => {
  it.each([
    {
      desc: 'a terminal queue item',
      terminalItem: { id: 1, status: 'completed', errorMessage: null },
      taskState: null,
    },
    {
      desc: 'task.status="done" even with no terminal queue item',
      terminalItem: null,
      taskState: {
        id: 100,
        status: 'done',
        workflowStatus: 'in_progress',
        workflowMode: null,
        parentId: null,
      },
    },
    {
      desc: 'task.workflowStatus="completed" (WorkflowRunner only sets task.status for subtasks)',
      terminalItem: null,
      taskState: {
        id: 100,
        status: 'in-progress',
        workflowStatus: 'completed',
        workflowMode: null,
        parentId: null,
      },
    },
  ])('completes via $desc', async ({ terminalItem, taskState }) => {
    mockQueueItemFindFirst.mockResolvedValue(terminalItem);
    mockResolveTaskWorkflowState.mockResolvedValue(taskState);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, freshLastRunAt());

    expectTaskSlotRelease('completed', 100);
  });
});

describe('advanceTheme — terminal resolution: failed/blocked', () => {
  it('holds (does not skip) a blocked task that is awaiting a user answer', async () => {
    mockQueueItemFindFirst.mockResolvedValue(null);
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'blocked',
      workflowStatus: 'in_progress',
      workflowMode: null,
      parentId: null,
    });
    mockIsAwaitingUserAnswer.mockResolvedValue(true);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, freshLastRunAt());

    expect(mockNotifyAwaitingUserAnswer).toHaveBeenCalledWith(1, 100);
    expect(mockOnTaskFailed).not.toHaveBeenCalled();
  });

  it('skips a failed terminal queue item, marks the task blocked, and advances', async () => {
    mockQueueItemFindFirst.mockResolvedValue({ id: 1, status: 'failed', errorMessage: 'boom' });
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'in-progress',
      workflowStatus: 'in_progress',
      workflowMode: null,
      parentId: null,
    });

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, freshLastRunAt());

    // NOTE: Task 1667 moved the blocked write into blockFailedCurrentTask (a transaction with its
    // reason row, pinned in auto-run-terminal-block.test.ts); the old direct task.update
    // assertion no longer described the code and failed on develop. Moved here by task 1736.
    expectTaskSlotRelease('failed', 100, 'boom');
    expect(mockNotifyTaskSkipped).toHaveBeenCalledWith(1, 100, 'boom');
  });

  it('回帰: 質問に回答して復帰したタスクを blocked に巻き戻さない', async () => {
    // 実測 2026-08-24 task 646: キュー項目が awaiting_question で cancelled →
    // 10秒後にユーザーが回答して workflowStatus=draft / status=todo になったのに、
    // スケジューラが古いスナップショットから blocked を書き戻していた。
    mockQueueItemFindFirst.mockResolvedValue({
      id: 1,
      status: 'failed',
      errorMessage: 'ステータス "awaiting_question" では次のフェーズを実行できません',
      completedAt: new Date('2026-08-24T00:53:24Z'),
    } as never);
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'blocked',
      workflowStatus: 'draft',
      workflowMode: null,
      parentId: null,
    });
    mockIsAwaitingUserAnswer.mockResolvedValue(false);
    // A user transition landed after the queue item went terminal.
    mockTransitionCount.mockResolvedValue(1);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, freshLastRunAt());

    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockOnTaskFailed).not.toHaveBeenCalled();
    expect(mockNotifyTaskSkipped).not.toHaveBeenCalled();
  });

  it('cancelled なキュー項目だけでは失敗扱いにしない', async () => {
    // cancelled = 配車の中止(auto-run停止 / 実行不能スキップ / 幽霊項目の一掃)。
    // タスク自体の失敗ではないので blocked を書いてはいけない。
    mockQueueItemFindFirst.mockResolvedValue({
      id: 1,
      status: 'cancelled',
      errorMessage: null,
      completedAt: new Date('2026-08-24T00:53:24Z'),
    } as never);
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'todo',
      workflowStatus: 'draft',
      workflowMode: null,
      parentId: null,
    });

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, freshLastRunAt());

    expect(mockTaskUpdate).not.toHaveBeenCalledWith({
      where: { id: 100, updatedAt: new Date(0) },
      data: { status: 'blocked', updatedAt: expect.any(Date) },
    });
    expect(mockOnTaskFailed).not.toHaveBeenCalled();
  });

  it('does not re-mark status when the task is already blocked', async () => {
    mockQueueItemFindFirst.mockResolvedValue({ id: 1, status: 'cancelled', errorMessage: null });
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'blocked',
      workflowStatus: 'in_progress',
      workflowMode: null,
      parentId: null,
    });
    mockIsAwaitingUserAnswer.mockResolvedValue(false);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, freshLastRunAt());

    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expectTaskSlotRelease('failed', 100);
  });

  it('falls back to a generic message when the terminal item has no errorMessage', async () => {
    mockQueueItemFindFirst.mockResolvedValue(null);
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'failed',
      workflowStatus: 'in_progress',
      workflowMode: null,
      parentId: null,
    });

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, freshLastRunAt());

    expectTaskSlotRelease('failed', 100, expect.stringContaining('100'));
  });
});

describe('advanceTheme — confirmed-vanished task (task 651)', () => {
  it('records task.skipped(cause=task_vanished), notifies, and advances — never writes task.blocked', async () => {
    mockQueueItemFindFirst.mockResolvedValue({
      id: 1,
      status: 'cancelled',
      errorMessage:
        'タスク行が見つからないため、残留キュー項目を自動キャンセルしました（タスク 648）',
    });
    mockResolveTaskWorkflowState.mockResolvedValue(null);

    await internal(scheduler).advanceTheme(1, 648, 'priority', 1, freshLastRunAt());

    expect(mockNotifyTaskVanished).toHaveBeenCalledWith(1, 648);
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockOnTaskFailed).not.toHaveBeenCalled();
    expect(mockNotifyTaskSkipped).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('does not take the vanished-task branch when the task still resolves (not vanished)', async () => {
    mockQueueItemFindFirst.mockResolvedValue({
      id: 1,
      status: 'cancelled',
      errorMessage:
        'タスク行が見つからないため、残留キュー項目を自動キャンセルしました（タスク 648）',
    });
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 648,
      status: 'todo',
      workflowStatus: 'draft',
      workflowMode: null,
      parentId: null,
    });

    await internal(scheduler).advanceTheme(1, 648, 'priority', 1, freshLastRunAt());

    expect(mockNotifyTaskVanished).not.toHaveBeenCalled();
  });

  it('does not take the vanished-task branch for an ordinary cancelled item (no vanished marker)', async () => {
    mockQueueItemFindFirst.mockResolvedValue({
      id: 1,
      status: 'cancelled',
      errorMessage: 'タスクは既に終端状態のため、残留キュー項目を自動キャンセルしました',
    });
    mockResolveTaskWorkflowState.mockResolvedValue(null);

    await internal(scheduler).advanceTheme(1, 648, 'priority', 1, freshLastRunAt());

    expect(mockNotifyTaskVanished).not.toHaveBeenCalled();
  });
});

describe('advanceTheme — vanished queue item (neither active nor terminal)', () => {
  it('re-enqueues the same task to resume a mid-workflow task', async () => {
    mockQueueItemFindFirst.mockResolvedValue(null);
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'in-progress',
      workflowStatus: 'in_progress',
      workflowMode: null,
      parentId: null,
    });

    await internal(scheduler).advanceTheme(1, 100, 'priority', 0, freshLastRunAt());

    expect(mockEnqueue).toHaveBeenCalledWith({ taskId: 100, themeId: 1, priority: 50 });
    expect(mockSetCurrentTask).toHaveBeenCalledWith(1, 100);
  });

  it('silently tolerates a race where the item was already re-created by another tick', async () => {
    mockQueueItemFindFirst.mockResolvedValue(null);
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'in-progress',
      workflowStatus: 'in_progress',
      workflowMode: null,
      parentId: null,
    });
    mockEnqueue.mockImplementation(() => Promise.reject(new Error('Task is already in the queue')));

    await expect(
      internal(scheduler).advanceTheme(1, 100, 'priority', 0, freshLastRunAt()),
    ).resolves.toBeUndefined();
    expect(mockSetCurrentTask).not.toHaveBeenCalled();
  });

  it('logs but does not throw on a genuine re-enqueue failure', async () => {
    mockQueueItemFindFirst.mockResolvedValue(null);
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'in-progress',
      workflowStatus: 'in_progress',
      workflowMode: null,
      parentId: null,
    });
    mockEnqueue.mockImplementation(() => Promise.reject(new Error('db unreachable')));

    await expect(
      internal(scheduler).advanceTheme(1, 100, 'priority', 0, freshLastRunAt()),
    ).resolves.toBeUndefined();
  });
});

it('uses the durable answer time even when the scheduler holds an old tenure snapshot', async () => {
  mockResumeTransition.mockResolvedValue({ createdAt: new Date() });
  mockGetThemeActiveQueueItems.mockResolvedValue([{ id: 1, taskId: 100, status: 'running' }]);
  await internal(scheduler).advanceTheme(
    1,
    100,
    'priority',
    1,
    new Date(Date.now() - TEST_MAX_TASK_WALL_MS * 4).toISOString(),
  );
  expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
  expect(mockTaskUpdate).not.toHaveBeenCalled();
  expect(mockResumeTransition).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        taskId: 100,
        fromStatus: 'awaiting_question',
        cause: { in: ['intake_question_answered', 'question_resolved'] },
      }),
    }),
  );
});

it('a resumed run still reaches the hard ceiling after its own budget expires', async () => {
  mockResumeTransition.mockResolvedValue({
    createdAt: new Date(Date.now() - TEST_MAX_TASK_WALL_MS * 3 - 500),
  });
  mockHasLiveExecution.mockResolvedValue(true);
  await internal(scheduler).advanceTheme(
    1,
    100,
    'priority',
    1,
    new Date(Date.now() - TEST_MAX_TASK_WALL_MS * 4).toISOString(),
  );
  expect(mockNotifyHangBackstop).toHaveBeenCalled();
});

it('a hang timeout stops execution but preserves uncommitted work for diagnosis and retry', async () => {
  mockResolveTaskWorkingDirectory.mockResolvedValue({
    themeId: 1,
    workingDirectory: '/repo/work',
    theme: null,
  });
  await internal(scheduler).advanceTheme(1, 100, 'priority', 1, staleLastRunAt());
  expect(mockStopTaskTreeAgents).toHaveBeenCalledWith(100);
  expect(mockRevertChanges).not.toHaveBeenCalled();
  expect(mockTaskUpdate).toHaveBeenCalledWith({
    where: { id: 100, updatedAt: new Date(0) },
    data: { status: 'blocked', updatedAt: expect.any(Date) },
  });
});

it('actual scheduler waits for a same-task lifecycle owner before reading the hang budget', async () => {
  const { withTaskLifecycleLock } = await import('../task-lifecycle-lock');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const answer = withTaskLifecycleLock(100, async () => {
    await gate;
  });
  const tick = internal(scheduler).advanceTheme(
    1,
    100,
    'priority',
    1,
    new Date(Date.now() - TEST_MAX_TASK_WALL_MS * 4).toISOString(),
  );
  try {
    await withTaskLifecycleLock(101, async () => {});
    expect(mockResumeTransition).not.toHaveBeenCalled();
    expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
    // Model the committed answer visible when ownership is released.
    mockResumeTransition.mockResolvedValue({ createdAt: new Date() });
    mockGetThemeActiveQueueItems.mockResolvedValue([{ id: 1, taskId: 100, status: 'running' }]);
  } finally {
    release();
    await Promise.all([answer, tick]);
  }
  expect(mockResumeTransition).toHaveBeenCalled();
  expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
});
