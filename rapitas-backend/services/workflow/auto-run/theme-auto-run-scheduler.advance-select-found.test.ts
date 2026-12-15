/**
 * theme-auto-run-scheduler.advance-select-found.test
 *
 * advanceTheme() when selection finds a task: the enqueue, the stale-workflowStatus re-run
 * reset and the enqueue race/failure handling. Split from advance-select.test for the
 * file-size limit (task 1669).
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import {
  ThemeAutoRunScheduler,
  internal,
  resetSchedulerSingleton,
  resetAllMocks,
  mockTaskFindMany,
  mockSelectNextTask,
  mockTaskFindUnique,
  mockTaskUpdate,
  mockEnqueue,
  mockSetCurrentTask,
  mockLogCycleEvent,
  mockBroadcast,
  mockRecordTransition,
  mockGetIdleStopMinutes,
  mockTaskCount,
  mockNotifyAllBlocked,
  mockNotifyHeldTasks,
} from './theme-auto-run-scheduler.test-support';
import { useNonTransactionalClient } from './theme-auto-run-scheduler.test-support.prisma-mocks';

useNonTransactionalClient();

let scheduler: ThemeAutoRunScheduler;

beforeEach(() => {
  resetAllMocks();
  resetSchedulerSingleton();
  scheduler = ThemeAutoRunScheduler.getInstance();
});

describe('advanceTheme — selection: task found', () => {
  it('enqueues a freshly-selected task as-is (no re-run reset needed)', async () => {
    mockSelectNextTask.mockResolvedValue({ found: true, taskId: 200 });
    mockTaskFindUnique.mockResolvedValue({ workflowStatus: 'draft' });

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockEnqueue).toHaveBeenCalledWith({ taskId: 200, themeId: 1, priority: 50 });
    expect(mockSetCurrentTask).toHaveBeenCalledWith(1, 200);
    expect(mockBroadcast).toHaveBeenCalled();
  });

  it.each(['verify_done', 'completed'])(
    'resets a re-run task whose stale workflowStatus is %s back to draft before enqueueing',
    async (staleStatus) => {
      mockSelectNextTask.mockResolvedValue({ found: true, taskId: 201 });
      mockTaskFindUnique.mockResolvedValue({ workflowStatus: staleStatus });

      await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

      expect(mockTaskUpdate).toHaveBeenCalledWith({
        where: { id: 201 },
        data: { workflowStatus: 'draft' },
      });
      expect(mockEnqueue).toHaveBeenCalledWith({ taskId: 201, themeId: 1, priority: 50 });
    },
  );

  // task 755: this reset used to skip recordTransition, leaving no audit
  // trail for how a re-run task got back to 'draft' (task #572's timeline
  // was missing exactly this row between reconciler_requeue and the next
  // research_done — see incident-signature-detectors RECOVERY_REQUEUE_CAUSES
  // note on why the cause is intentionally NOT added to that set).
  it.each(['verify_done', 'completed'])(
    'records a stale_terminal_reset transition when resetting a re-run task from %s',
    async (staleStatus) => {
      mockSelectNextTask.mockResolvedValue({ found: true, taskId: 204 });
      mockTaskFindUnique.mockResolvedValue({ workflowStatus: staleStatus });

      await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

      expect(mockRecordTransition).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: 204,
          fromStatus: staleStatus,
          toStatus: 'draft',
          actor: 'system',
          cause: 'stale_terminal_reset',
        }),
      );
    },
  );

  it('does not record a transition when a freshly-selected task needs no reset', async () => {
    mockSelectNextTask.mockResolvedValue({ found: true, taskId: 205 });
    mockTaskFindUnique.mockResolvedValue({ workflowStatus: 'draft' });

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockRecordTransition).not.toHaveBeenCalled();
  });

  it('tracks the task without re-enqueuing when a race already queued it', async () => {
    mockSelectNextTask.mockResolvedValue({ found: true, taskId: 202 });
    mockTaskFindUnique.mockResolvedValue({ workflowStatus: 'draft' });
    mockEnqueue.mockImplementation(() => Promise.reject(new Error('Task is already in the queue')));

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockSetCurrentTask).toHaveBeenCalledWith(1, 202);
  });

  it('does not track the task when enqueue fails for a real (non-race) reason', async () => {
    mockSelectNextTask.mockResolvedValue({ found: true, taskId: 203 });
    mockTaskFindUnique.mockResolvedValue({ workflowStatus: 'draft' });
    mockEnqueue.mockImplementation(() => Promise.reject(new Error('db unreachable')));

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockSetCurrentTask).not.toHaveBeenCalled();
  });

  // 2026-09-27: one blocked task routes EVERY dry point through the all_blocked
  // branch, and holds on other tasks became invisible again there — the shape
  // that hid #911 for 15 days. Measured: the branch reported "1 blocked" while
  // four further tasks sat held.
  it('reports held tasks on the all_blocked branch too, not only on all_done', async () => {
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_blocked' });
    mockGetIdleStopMinutes.mockResolvedValue(60); // armed → no dev restart, no refill
    mockTaskCount.mockResolvedValue(1); // one blocked task
    // The skip queries and countHeldTasks share mockTaskFindMany; route by shape.
    mockTaskFindMany.mockImplementation((args: unknown) => {
      const where = (args as { where?: { OR?: unknown[] } })?.where;
      if (!where?.OR) return Promise.resolve([]);
      return Promise.resolve([
        {
          id: 1100,
          status: 'in-progress',
          workflowStatus: 'awaiting_question',
          workflowDisabled: false,
          autoRunExcluded: true,
        },
        {
          id: 1108,
          status: 'todo',
          workflowStatus: null,
          workflowDisabled: false,
          autoRunExcluded: true,
        },
      ]);
    });

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockNotifyAllBlocked).toHaveBeenCalled();
    expect(mockNotifyHeldTasks).toHaveBeenCalled();
    const idleEvent = mockLogCycleEvent.mock.calls.find((c) => c[0] === 'theme.idle');
    expect(idleEvent?.[1]).toMatchObject({ cause: 'all_blocked', blocked: 1, held: 2 });
  });

  it('excludes currently-blocked tasks from selection via skipIds', async () => {
    // First call = blocked tasks, second call = halted tasks (task 881) — the
    // two skip queries share mockTaskFindMany, so they must be stubbed
    // per-call rather than with a single blanket resolved value.
    mockTaskFindMany.mockResolvedValueOnce([{ id: 50 }, { id: 51 }]).mockResolvedValueOnce([]);
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockSelectNextTask).toHaveBeenCalledWith(
      expect.anything(),
      1,
      'priority',
      [50, 51],
      0,
      null, // R6: success-rate signal (mocked to null = legacy ordering)
      undefined, // task 573 B: no open auto-PRs (mocked) → no scope-overlap context
    );
  });
});
