/**
 * ci-wait-outcome.test
 *
 * Task 1554: a task whose item was released while its PR waits for CI must
 * free the theme slot WITHOUT being counted as completed, and the theme must
 * select the next task in the same tick (example-table rows 1 and 3).
 * Driven through the real scheduler tick with the shared scheduler harness.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import {
  ThemeAutoRunScheduler,
  internal,
  resetSchedulerSingleton,
  resetAllMocks,
  mockGetThemeActiveQueueItems,
  mockQueueItemFindFirst,
  mockResolveTaskWorkflowState,
  mockSelectNextTask,
  mockTaskFindUnique,
  mockEnqueue,
  mockSetCurrentTask,
  mockLogCycleEvent,
  mockThemeAutoRunUpdateMany,
  mockNotifyHangBackstop,
} from '../../theme-auto-run-scheduler.test-support';
import { mockStopTaskTreeAgents } from '../../theme-auto-run-scheduler.test-support.collaborator-mocks';
// Loaded after the harness so its mock.module() registrations apply first.
const { __resetPreemptMarksForTests, getPreemptMark, setPreemptMark } =
  await import('../ci-repair-preempt-state');
const { isReleasedWithoutCompletion } = await import('../ci-wait-outcome');

const A = 1530;
const B = 1531;
let scheduler: ThemeAutoRunScheduler;

function terminalItem(status: string, currentPhase?: string) {
  return {
    id: 4687,
    status,
    errorMessage: null,
    completedAt: new Date(),
    ...(currentPhase ? { currentPhase } : {}),
  } as unknown as { id: number; status: string; errorMessage: string | null };
}

function taskState(status: string, workflowStatus: string) {
  return { id: A, status, workflowStatus, workflowMode: null, parentId: null };
}

/** Data written by every themeAutoRun.updateMany call that cleared A as head. */
function releaseWrites(): Array<Record<string, unknown>> {
  return (
    mockThemeAutoRunUpdateMany.mock.calls as unknown as Array<
      [{ where: unknown; data: Record<string, unknown> }]
    >
  )
    .filter(([args]) => (args.where as { currentTaskId?: number }).currentTaskId === A)
    .map(([args]) => args.data);
}

function cycleEvents(name: string): unknown[] {
  return mockLogCycleEvent.mock.calls.filter((c) => (c as unknown[])[0] === name);
}

beforeEach(() => {
  resetAllMocks();
  mockStopTaskTreeAgents.mockClear();
  __resetPreemptMarksForTests();
  resetSchedulerSingleton();
  scheduler = ThemeAutoRunScheduler.getInstance();
  mockGetThemeActiveQueueItems.mockResolvedValue([]);
  mockThemeAutoRunUpdateMany.mockResolvedValue({ count: 1 });
});

describe('CI 待ちで枠を手放す（例の表 1 行目）', () => {
  it('A の枠を released で外し、完了とは数えず、同じ tick で B を選ぶ', async () => {
    mockQueueItemFindFirst.mockResolvedValue(terminalItem('completed', 'awaiting_ci'));
    mockResolveTaskWorkflowState.mockResolvedValue(taskState('in-progress', 'verify_done'));
    mockSelectNextTask.mockResolvedValue({ found: true, taskId: B });
    mockTaskFindUnique.mockResolvedValue({ workflowStatus: 'draft' });

    await internal(scheduler).advanceTheme(1, A, 'priority', 0, new Date().toISOString());

    const writes = releaseWrites();
    expect(writes.length).toBeGreaterThan(0);
    expect(writes[0]).toMatchObject({ currentTaskId: null });
    expect(writes[0]).not.toHaveProperty('processedCount');
    expect(cycleEvents('task.completed')).toHaveLength(0);
    expect(mockLogCycleEvent).toHaveBeenCalledWith(
      'theme.slot_released_for_ci',
      expect.objectContaining({ theme: 1, task: A, cause: 'ci_wait' }),
    );
    expect(mockEnqueue).toHaveBeenCalledWith({ taskId: B, themeId: 1, priority: 50 });
    expect(mockSetCurrentTask).toHaveBeenCalledWith(1, B);
    expect(mockEnqueue).not.toHaveBeenCalledWith(expect.objectContaining({ taskId: A }));
  });

  it('手放した直後に ci-self-repair が A を実装担当へ戻しても、完了扱いにしない', async () => {
    mockQueueItemFindFirst.mockResolvedValue(terminalItem('completed', 'awaiting_ci'));
    mockResolveTaskWorkflowState.mockResolvedValue(taskState('in-progress', 'plan_approved'));
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });

    await internal(scheduler).advanceTheme(1, A, 'priority', 0, new Date().toISOString());

    expect(cycleEvents('task.completed')).toHaveLength(0);
    expect(releaseWrites()[0]).not.toHaveProperty('processedCount');
  });

  it('競合解消待ち（awaiting_merge）も同じく完了とは数えない', async () => {
    mockQueueItemFindFirst.mockResolvedValue(terminalItem('completed', 'awaiting_merge'));
    mockResolveTaskWorkflowState.mockResolvedValue(taskState('in-progress', 'verify_done'));
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });

    await internal(scheduler).advanceTheme(1, A, 'priority', 0, new Date().toISOString());

    expect(cycleEvents('task.completed')).toHaveLength(0);
  });
});

describe('CI が緑でマージされた（例の表 3 行目）', () => {
  it('タスクが done なら従来どおり completed として数える', async () => {
    mockQueueItemFindFirst.mockResolvedValue(terminalItem('completed', 'awaiting_ci'));
    mockResolveTaskWorkflowState.mockResolvedValue(taskState('done', 'completed'));
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });

    await internal(scheduler).advanceTheme(1, A, 'priority', 0, new Date().toISOString());

    expect(releaseWrites()[0]).toMatchObject({ processedCount: { increment: 1 } });
    expect(cycleEvents('task.completed')).toHaveLength(1);
    expect(cycleEvents('theme.slot_released_for_ci')).toHaveLength(0);
  });

  it('phase を持たない旧形式の completed 項目は従来の完了経路のまま', async () => {
    mockQueueItemFindFirst.mockResolvedValue(terminalItem('completed'));
    mockResolveTaskWorkflowState.mockResolvedValue(taskState('in-progress', 'verify_done'));
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });

    await internal(scheduler).advanceTheme(1, A, 'priority', 0, new Date().toISOString());

    expect(cycleEvents('task.completed')).toHaveLength(1);
  });
});

describe('CI 修正のために上限で止めた B', () => {
  it('forced の印がある B の cancelled 項目は block せず priority 50 で再投入する', async () => {
    setPreemptMark(A, { repairTaskId: 99, themeId: 1, requestedAt: 0, state: 'forced' });
    mockQueueItemFindFirst.mockResolvedValue(terminalItem('cancelled'));
    mockResolveTaskWorkflowState.mockResolvedValue(taskState('in-progress', 'in_progress'));

    await internal(scheduler).advanceTheme(1, A, 'priority', 0, new Date().toISOString());

    expect(mockEnqueue).toHaveBeenCalledWith({ taskId: A, themeId: 1, priority: 50 });
    expect(cycleEvents('task.blocked')).toHaveLength(0);
    expect(mockLogCycleEvent).toHaveBeenCalledWith(
      'task.preempted_for_ci_repair',
      expect.objectContaining({ via: 'ceiling', requeued: true }),
    );
    // Only the stop we caused is forgiven; a later real failure blocks as usual.
    expect(getPreemptMark(A)?.state).toBe('parked');
  });
});

describe('hang_backstop は CI 待ちの A に発火しない（例の表 6 行目）', () => {
  it('在籍時間の上限を大きく超えていても、A を止めず block せず枠だけ返す', async () => {
    mockQueueItemFindFirst.mockResolvedValue(terminalItem('completed', 'awaiting_ci'));
    mockResolveTaskWorkflowState.mockResolvedValue(taskState('in-progress', 'verify_done'));
    mockTaskFindUnique.mockResolvedValue({ workflowStatus: 'verify_done' });
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });
    const longAgo = new Date(Date.now() - 6 * 3_600_000).toISOString();

    await internal(scheduler).advanceTheme(1, A, 'priority', 0, longAgo);

    expect(mockStopTaskTreeAgents).not.toHaveBeenCalled();
    expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
    expect(cycleEvents('task.hang_backstop')).toHaveLength(0);
    expect(cycleEvents('task.blocked')).toHaveLength(0);
    expect(cycleEvents('theme.slot_released_for_ci')).toHaveLength(1);
  });
});

describe('isReleasedWithoutCompletion', () => {
  it('空・null・未設定では false', () => {
    expect(isReleasedWithoutCompletion(null, null)).toBe(false);
    expect(
      isReleasedWithoutCompletion({ status: 'completed', currentPhase: 'awaiting_ci' }, null),
    ).toBe(false);
    expect(
      isReleasedWithoutCompletion(
        { status: 'failed', currentPhase: 'awaiting_ci' },
        { status: 'in-progress' },
      ),
    ).toBe(false);
  });
});
