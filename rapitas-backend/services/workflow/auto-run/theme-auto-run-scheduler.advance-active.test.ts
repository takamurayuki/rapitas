import { expectTaskSlotRelease } from './theme-auto-run-scheduler.test-support';
import {
  mockStopTaskTreeAgents,
  mockResumeTransition,
} from './theme-auto-run-scheduler.test-support.collaborator-mocks';
/**
 * theme-auto-run-scheduler.advance-active.test
 *
 * Covers advanceTheme() when a currentTaskId is already tracked: the hang
 * backstop, in-flight queue items (incl. the plan-approval hand-back of task
 * 1736 and the legacy pause when it cannot hand back) and the stall-guard
 * fall-through. Terminal resolution and the vanished-item recovery live in
 * theme-auto-run-scheduler.advance-terminal.test.ts (split for the 500-line limit).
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
  mockResolveLastProgressAt,
  mockNotifyAwaitingUserAnswer,
  mockNotifyHangBackstop,
  mockTaskUpdate,
  mockRevertChanges,
  mockOnTaskFailed,
  mockOnTaskCompleted,
  mockOnAwaitingPlanApproval,
  mockNotifyAwaitingPlanApproval,
  mockGetThemeActiveQueueItems,
  mockQueueItemFindFirst,
  mockResolveTaskWorkflowState,
  mockEnqueue,
  mockBroadcast,
  mockReleaseStaleActiveItems,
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
    expect(mockRecordTransition).toHaveBeenCalledWith({
      taskId: 100,
      fromStatus: 'plan_approved',
      toStatus: 'blocked',
      actor: 'system',
      cause: 'auto_run_hang_backstop',
      metadata: {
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
    });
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

  it('still force-stops past the 3x hard ceiling even with a live heartbeat (runaway-token guard)', async () => {
    mockIsAwaitingUserAnswer.mockResolvedValue(false);
    mockHasLiveExecution.mockResolvedValue(true);
    const past3x = new Date(Date.now() - TEST_MAX_TASK_WALL_MS * 3 - 500).toISOString();

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, past3x);

    expect(mockNotifyHangBackstop).toHaveBeenCalled();
    expect(mockTaskUpdate).toHaveBeenCalledWith({
      where: { id: 100, updatedAt: new Date(0) },
      data: { status: 'blocked', updatedAt: expect.any(Date) },
    });
  });

  it('フェーズ継ぎ目で直前に進捗があれば停止しない — 実行行が一瞬いない隙間 (task 585)', async () => {
    // implementer がコミットを終えて completed になり、verifier の実行行が
    // まだ作られていない30秒の隙間。hasLiveExecution は false になるが、
    // 8秒前に phase_completed 遷移がある = 進行中。
    mockIsAwaitingUserAnswer.mockResolvedValue(false);
    mockHasLiveExecution.mockResolvedValue(false);
    // 壁時計(テストでは短縮値)より新しい進捗 = 直前に前進している。
    mockResolveLastProgressAt.mockResolvedValue(
      Date.now() - Math.floor(TEST_MAX_TASK_WALL_MS / 10),
    );
    mockGetThemeActiveQueueItems.mockResolvedValue([{ id: 1, taskId: 100, status: 'running' }]);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, staleLastRunAt());

    expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockOnTaskFailed).not.toHaveBeenCalled();
  });

  it('進捗が途絶えていれば従来どおり停止する(本当のハング)', async () => {
    mockIsAwaitingUserAnswer.mockResolvedValue(false);
    mockHasLiveExecution.mockResolvedValue(false);
    // 最後の進捗が壁時計より前 = 動いていない。
    mockResolveLastProgressAt.mockResolvedValue(Date.now() - TEST_MAX_TASK_WALL_MS - 5_000);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, staleLastRunAt());

    expect(mockNotifyHangBackstop).toHaveBeenCalled();
    expect(mockTaskUpdate).toHaveBeenCalledWith({
      where: { id: 100, updatedAt: new Date(0) },
      data: { status: 'blocked', updatedAt: expect.any(Date) },
    });
  });

  it('進捗が続いていても3倍の絶対上限を超えたら停止する(暴走ガード)', async () => {
    mockIsAwaitingUserAnswer.mockResolvedValue(false);
    mockHasLiveExecution.mockResolvedValue(false);
    mockResolveLastProgressAt.mockResolvedValue(Date.now() - 100);
    const past3x = new Date(Date.now() - TEST_MAX_TASK_WALL_MS * 3 - 500).toISOString();

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, past3x);

    expect(mockNotifyHangBackstop).toHaveBeenCalled();
  });

  it('壁時計超過でも進捗ありなら「解決」まで進む — 停止しないことと前進が両立する (theme wedge 回帰)', async () => {
    // 実測事故: task 594 が壁時計を超えた状態で完了したところ、
    // 「progressed 429s ago — deferring」を出したまま毎tick早期returnし、
    // 完了タスクを currentTaskId に抱えたまま9件の実行可能タスクを放置した。
    // 猶予は「強制停止しない」だけを意味し、通常の解決処理は必ず走ること。
    mockIsAwaitingUserAnswer.mockResolvedValue(false);
    mockHasLiveExecution.mockResolvedValue(false);
    mockResolveLastProgressAt.mockResolvedValue(
      Date.now() - Math.floor(TEST_MAX_TASK_WALL_MS / 10),
    );
    mockGetThemeActiveQueueItems.mockResolvedValue([]); // 実行中の項目は無い
    mockQueueItemFindFirst.mockResolvedValue({ id: 1, status: 'completed', errorMessage: null });

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, staleLastRunAt());

    // 強制停止はしない
    expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
    // かつ、完了として解決され次へ進む
    expectTaskSlotRelease('completed', 100);
  });

  it('does not trigger the backstop for a task still within its wall budget', async () => {
    mockGetThemeActiveQueueItems.mockResolvedValue([{ id: 1, taskId: 100, status: 'running' }]);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 0, freshLastRunAt());

    expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
  });

  it('does not trigger the backstop when lastRunAt is null', async () => {
    mockGetThemeActiveQueueItems.mockResolvedValue([{ id: 1, taskId: 100, status: 'running' }]);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 0, null);

    expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
  });
});

describe('advanceTheme — active queue item present', () => {
  it('waits (no side effects) while the item is queued/running', async () => {
    mockGetThemeActiveQueueItems.mockResolvedValue([{ id: 1, taskId: 100, status: 'running' }]);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 0, freshLastRunAt());

    expect(mockQueueItemFindFirst).not.toHaveBeenCalled();
    expect(mockOnTaskCompleted).not.toHaveBeenCalled();
    expect(mockOnTaskFailed).not.toHaveBeenCalled();
  });

  it('枠を離せないときは従来どおりテーマを止める — waiting_approval pauses the theme', async () => {
    mockGetThemeActiveQueueItems.mockResolvedValue([
      { id: 1, taskId: 100, status: 'waiting_approval' },
    ]);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 0, freshLastRunAt());

    expect(mockOnAwaitingPlanApproval).toHaveBeenCalledWith(1);
    expect(mockNotifyAwaitingPlanApproval).toHaveBeenCalledWith(1, 100);
    expect(mockBroadcast).toHaveBeenCalled();
  });

  it('only counts items belonging to the CURRENT task, ignoring other tasks in the theme queue', async () => {
    mockGetThemeActiveQueueItems.mockResolvedValue([{ id: 1, taskId: 999, status: 'running' }]);
    mockQueueItemFindFirst.mockResolvedValue(null);
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'in-progress',
      workflowStatus: 'in_progress',
      workflowMode: null,
      parentId: null,
    });

    await internal(scheduler).advanceTheme(1, 100, 'priority', 0, freshLastRunAt());

    // No active item for task 100 itself → falls through to the terminal-item lookup.
    expect(mockQueueItemFindFirst).toHaveBeenCalled();
  });
});

describe('advanceTheme — plan approval hand-back (task 1736)', () => {
  it('releases the slot instead of pausing: no pause, no legacy notice', async () => {
    mockReleaseAwaitingApprovalSlot.mockResolvedValue(true);
    mockGetThemeActiveQueueItems.mockResolvedValue([
      { id: 1, taskId: 100, status: 'waiting_approval' },
    ]);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, freshLastRunAt());

    expect(mockReleaseAwaitingApprovalSlot).toHaveBeenCalledTimes(1);
    expect(mockOnAwaitingPlanApproval).not.toHaveBeenCalled();
    expect(mockNotifyAwaitingPlanApproval).not.toHaveBeenCalled();
    expect(mockGetThemeActiveQueueItems).not.toHaveBeenCalled();
  });

  it('runs before the tenure wall: a long approval wait is never force-stopped', async () => {
    mockReleaseAwaitingApprovalSlot.mockResolvedValue(true);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, staleLastRunAt());

    expect(mockStopTaskTreeAgents).not.toHaveBeenCalled();
    expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });
});

describe('advanceTheme — stall guard fall-through (task 618)', () => {
  it('残留項目が解除されたら同一ティックで終端解決まで進む — 完了タスクを保持し続けない (事例2)', async () => {
    // done タスク 100 が 'running' 残留項目を握ったままの形。ガードが解除
    // (released=1) したら、待機 return せず isCompleted 解決に到達すること。
    mockGetThemeActiveQueueItems.mockResolvedValue([{ id: 1, taskId: 100, status: 'running' }]);
    mockReleaseStaleActiveItems.mockResolvedValue(1);
    // 解除直後: 残留項目は 'cancelled' の終端項目になっているが、
    // task.status='done' が先勝ちして「完了」として解決される（順序の固定）。
    mockQueueItemFindFirst.mockResolvedValue({ id: 1, status: 'cancelled', errorMessage: null });
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 100,
      status: 'done',
      workflowStatus: 'in_progress',
      workflowMode: null,
      parentId: null,
    });

    await internal(scheduler).advanceTheme(1, 100, 'priority', 1, freshLastRunAt());

    expect(mockReleaseStaleActiveItems).toHaveBeenCalledTimes(1);
    const args = mockReleaseStaleActiveItems.mock.calls[0] as unknown as [
      unknown,
      number,
      number,
      Array<{ id: number; taskId: number; status: string }>,
    ];
    expect(args[1]).toBe(1);
    expect(args[2]).toBe(100);
    expect(args[3]).toEqual([{ id: 1, taskId: 100, status: 'running' }]);
    expectTaskSlotRelease('completed', 100);
  });

  it('解除ゼロ（通常の非終端タスク）なら従来どおり無副作用で待機する', async () => {
    mockGetThemeActiveQueueItems.mockResolvedValue([{ id: 1, taskId: 100, status: 'running' }]);
    mockReleaseStaleActiveItems.mockResolvedValue(0);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 0, freshLastRunAt());

    expect(mockQueueItemFindFirst).not.toHaveBeenCalled();
    expect(mockOnTaskCompleted).not.toHaveBeenCalled();
    expect(mockOnTaskFailed).not.toHaveBeenCalled();
  });

  it('枠を離せないときは従来どおりテーマを止める — 解除ゼロでも waiting_approval の一時停止パスは動く', async () => {
    mockGetThemeActiveQueueItems.mockResolvedValue([
      { id: 1, taskId: 100, status: 'waiting_approval' },
    ]);
    mockReleaseStaleActiveItems.mockResolvedValue(0);

    await internal(scheduler).advanceTheme(1, 100, 'priority', 0, freshLastRunAt());

    expect(mockOnAwaitingPlanApproval).toHaveBeenCalledWith(1);
    expect(mockNotifyAwaitingPlanApproval).toHaveBeenCalledWith(1, 100);
  });
});
