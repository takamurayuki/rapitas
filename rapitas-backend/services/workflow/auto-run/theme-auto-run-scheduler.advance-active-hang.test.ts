/**
 * theme-auto-run-scheduler.advance-active-hang.test
 *
 * The hang backstop on a tracked task: when it stops, blocks and releases the slot, and the row
 * it records. Split from advance-active.test for the file-size limit (task 1669).
 */
import { expectTaskSlotRelease } from './theme-auto-run-scheduler.test-support';
import {
  mockStopTaskTreeAgents,
  mockResumeTransition,
} from './theme-auto-run-scheduler.test-support.collaborator-mocks';
import { describe, it, expect, beforeEach, mock } from 'bun:test';
import {
  ThemeAutoRunScheduler,
  internal,
  resetSchedulerSingleton,
  resetAllMocks,
  TEST_MAX_TASK_WALL_MS,
  mockIsAwaitingUserAnswer,
  mockHasLiveExecution,
  mockResolveLastProgressAt,
  mockNotifyAwaitingUserAnswer,
  mockNotifyHangBackstop,
  mockTaskUpdate,
  mockRevertChanges,
  mockOnTaskFailed,
  mockGetThemeActiveQueueItems,
  mockResolveTaskWorkflowState,
  mockEnqueue,
  mockBroadcast,
  mockIsOverlapHeld,
  mockRecordTransition,
  mockTaskFindUnique,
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

describe('advanceTheme — hang backstop', () => {
  it.each(['todo', 'in-progress', 'blocked'])(
    'preserves %s question waits but releases the theme slot',
    async (status) => {
      mockResolveTaskWorkflowState.mockResolvedValue({
        id: 100,
        status,
        workflowStatus: 'awaiting_question',
        workflowMode: null,
        parentId: null,
      });
      for (let tick = 0; tick < 3; tick++) {
        await internal(scheduler).advanceTheme(1, 100, 'priority', 0, freshLastRunAt());
      }
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(mockStopTaskTreeAgents).not.toHaveBeenCalled();
      expect(mockTaskUpdate).not.toHaveBeenCalled();
      expect(mockNotifyAwaitingUserAnswer).toHaveBeenCalledWith(1, 100);
      expectTaskSlotRelease('released', 100);
      mockResolveTaskWorkflowState.mockResolvedValue({
        id: 100,
        status: 'in-progress',
        workflowStatus: 'draft',
        workflowMode: null,
        parentId: null,
      });
      await internal(scheduler).advanceTheme(1, 100, 'priority', 0, freshLastRunAt());
      expect(mockEnqueue).toHaveBeenCalledTimes(1);
    },
  );
  it('holds (does not stop) a wedged task that is awaiting a user answer', async () => {
    mockIsAwaitingUserAnswer.mockResolvedValue(true);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 0, staleLastRunAt());

    expect(mockNotifyAwaitingUserAnswer).toHaveBeenCalledWith(1, 100);
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockOnTaskFailed).not.toHaveBeenCalled();
  });

  // 2026-10-06, task 1114: the backend was down for hours while ThemeAutoRun
  // still pointed at it. 1114 had passed verify and its PR #833 had merged, so
  // the tenure wall was long past on the first tick after the restart — and the
  // backstop fired on a COMPLETED task (completed → blocked → draft), leaving
  // merged work queued to be redone.
  it.each([
    ['completed', { status: 'in-progress', workflowStatus: 'completed' }],
    ['done', { status: 'done', workflowStatus: 'verify_done' }],
    ['verify_done(マージ待ち)', { status: 'in-progress', workflowStatus: 'verify_done' }],
  ])(
    'ワークフローが既に決着したタスク(%s)は強制停止しない — 完了済みの作業をやり直しにしてはならない',
    async (_label, settled) => {
      mockIsAwaitingUserAnswer.mockResolvedValue(false);
      mockHasLiveExecution.mockResolvedValue(false);
      mockResolveLastProgressAt.mockResolvedValue(Date.now() - TEST_MAX_TASK_WALL_MS - 1000);
      mockTaskFindUnique.mockResolvedValue(settled);

      await internal(scheduler).advanceTheme(1, 100, 'priority', 1, staleLastRunAt());

      expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
      expect(mockRevertChanges).not.toHaveBeenCalled();
      // No demotion to blocked — that is what turned 1114 into work to redo.
      expect(mockTaskUpdate).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'blocked' }) }),
      );
    },
  );

  // The guard must stay narrow: a task that is genuinely mid-flight is still
  // force-stopped, which is the whole purpose of the backstop.
  it('決着していないタスクは従来どおり強制停止する(免除は終端状態のみ)', async () => {
    mockIsAwaitingUserAnswer.mockResolvedValue(false);
    mockHasLiveExecution.mockResolvedValue(false);
    mockResolveLastProgressAt.mockResolvedValue(Date.now() - TEST_MAX_TASK_WALL_MS - 1000);
    mockTaskFindUnique.mockResolvedValue({ status: 'in-progress', workflowStatus: 'in_progress' });
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'in-progress',
      workflowStatus: 'in_progress',
      workflowMode: null,
      parentId: null,
    });

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, staleLastRunAt());

    expect(mockNotifyHangBackstop).toHaveBeenCalledWith(1, 100, expect.any(Number));
  });

  it('force-stops and blocks a genuinely wedged task, then advances past it', async () => {
    mockIsAwaitingUserAnswer.mockResolvedValue(false);
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'in-progress',
      workflowStatus: 'plan_approved',
      workflowMode: null,
      parentId: null,
    });

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, staleLastRunAt());

    expect(mockNotifyHangBackstop).toHaveBeenCalledWith(1, 100, expect.any(Number));
    expect(mockTaskUpdate).toHaveBeenCalledWith({
      where: { id: 100, updatedAt: new Date(0) },
      data: { status: 'blocked', updatedAt: expect.any(Date) },
    });
    expectTaskSlotRelease('failed', 100, expect.stringContaining('100'));
    // Recurses with currentTaskId=null and globalActive decremented by 1.
    expect(mockBroadcast).toHaveBeenCalled();
    // Task 793: the row must name the backstop as the cause AND record a real
    // transition INTO blocked — fromStatus is the task's prior state
    // (workflowStatus 'plan_approved'), toStatus is 'blocked'. A self-loop
    // (from===to) would have hidden that the task actually became blocked.
    expect(mockRecordTransition).toHaveBeenCalledTimes(1);
    expect(mockRecordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 100,
        fromStatus: 'plan_approved',
        toStatus: 'blocked',
        actor: 'system',
        cause: 'auto_run_hang_backstop',
        // The row is written with the hold, so it also names the reason (task 1669).
        metadata: {
          reason: expect.stringContaining('壁時間'),
          source: 'auto-run-hang-backstop',
          taskStatusTo: 'blocked',
          wallMinutes: expect.any(Number),
          workflowStatus: 'plan_approved',
          taskStatusFrom: 'in-progress',
          // Task 1166 added this field and the assertion was not updated, so the
          // suite went red on merge (PR #865). Asserted as the literal `false`
          // rather than any Boolean because it carries the rule: the backstop may
          // force-stop a task that HAS executed, and #1166 exists precisely to
          // stop it firing on one that never got a slot.
          neverExecutedSinceCurrent: false,
        },
      }),
    );
  });

  it('does not force-stop a task held by the overlap guard — the wait is queued behind an open auto-PR, not wedged (task 793)', async () => {
    mockIsAwaitingUserAnswer.mockResolvedValue(false);
    mockIsOverlapHeld.mockReturnValue(true);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, staleLastRunAt());

    expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockOnTaskFailed).not.toHaveBeenCalled();
    expect(mockHasLiveExecution).not.toHaveBeenCalled();
  });

  it('defers the backstop while a live (fresh-heartbeat) execution is running — slow ≠ wedged (task 563)', async () => {
    mockIsAwaitingUserAnswer.mockResolvedValue(false);
    mockHasLiveExecution.mockResolvedValue(true);
    // In-flight queue item so the fall-through path waits instead of re-enqueuing.
    mockGetThemeActiveQueueItems.mockResolvedValue([{ id: 1, taskId: 100, status: 'running' }]);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, staleLastRunAt());

    expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockOnTaskFailed).not.toHaveBeenCalled();
  });
});
