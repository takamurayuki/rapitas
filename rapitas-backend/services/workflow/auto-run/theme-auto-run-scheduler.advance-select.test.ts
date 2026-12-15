/**
 * theme-auto-run-scheduler.advance-select.test
 *
 * Covers advanceTheme() when there is no currentTaskId: the global
 * concurrency gate, the self-deploy restart short-circuits, task selection
 * (all_done / other no-task reasons), the backlog refill vs.
 * idle-armed outcomes. A found task is covered in advance-select-found.test.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import {
  ThemeAutoRunScheduler,
  internal,
  resetSchedulerSingleton,
  resetAllMocks,
  TEST_AUTO_RUN_GLOBAL_MAX_CONCURRENCY,
  mockTaskFindMany,
  mockMaybeRestartForUpdate,
  mockSelectNextTask,
  mockPromoteBacklogForTheme,
  mockThemeAutoRunUpdateMany,
  mockNotifyAllDone,
  mockLogCycleEvent,
  mockShouldRefillBacklogNow,
  mockGetIdleStopMinutes,
  mockGetSelfRefillWindowStart,
  mockMarkSelfRefillSucceeded,
} from './theme-auto-run-scheduler.test-support';

let scheduler: ThemeAutoRunScheduler;

beforeEach(() => {
  resetAllMocks();
  resetSchedulerSingleton();
  scheduler = ThemeAutoRunScheduler.getInstance();
});

describe('advanceTheme — concurrency gate', () => {
  it('returns immediately without any query when the global cap is reached', async () => {
    await internal(scheduler).advanceTheme(
      1,
      null,
      'priority',
      TEST_AUTO_RUN_GLOBAL_MAX_CONCURRENCY,
      null,
    );

    expect(mockTaskFindMany).not.toHaveBeenCalled();
    expect(mockSelectNextTask).not.toHaveBeenCalled();
  });
});

describe('advanceTheme — self-deploy short-circuit', () => {
  it('skips selection entirely when a restart was just kicked off', async () => {
    mockMaybeRestartForUpdate.mockResolvedValue(true);

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockSelectNextTask).not.toHaveBeenCalled();
  });
});

describe('advanceTheme — selection: no task found', () => {
  it('does nothing for a non-all_done reason (e.g. awaiting_approval)', async () => {
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'awaiting_approval' });

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockPromoteBacklogForTheme).not.toHaveBeenCalled();
    expect(mockThemeAutoRunUpdateMany).not.toHaveBeenCalled();
  });

  it('skips the dev restart (not backlog refill) when the idle timer is armed at the dry point', async () => {
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });
    mockGetIdleStopMinutes.mockResolvedValue(60); // armed
    mockMaybeRestartForUpdate.mockResolvedValue(true);

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    // The task-boundary restart check (before selection) still ran once;
    // the all_done-branch restart is skipped while the timer is armed.
    expect(mockMaybeRestartForUpdate).toHaveBeenCalledTimes(1);
  });

  it('still allows the dry-point restart when the idle timer is disabled', async () => {
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });
    mockGetIdleStopMinutes.mockResolvedValue(0); // disabled
    mockMaybeRestartForUpdate.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockMaybeRestartForUpdate).toHaveBeenCalledTimes(2);
    expect(mockPromoteBacklogForTheme).not.toHaveBeenCalled();
  });

  it('does not attempt a refill (or call promoteBacklogForTheme) outside the self-refill gate', async () => {
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });
    mockShouldRefillBacklogNow.mockResolvedValue(false);

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockPromoteBacklogForTheme).not.toHaveBeenCalled();
    expect(mockThemeAutoRunUpdateMany).toHaveBeenCalledWith({
      where: { themeId: 1 },
      data: expect.objectContaining({ status: 'idle', enabled: true, currentTaskId: null }),
    });
    expect(mockLogCycleEvent).toHaveBeenCalledWith(
      'theme.idle',
      expect.objectContaining({ cause: 'all_done_backlog_empty' }),
    );
  });

  it('stays active when the self-refill gate allows it and the backlog refills at least one task', async () => {
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });
    mockShouldRefillBacklogNow.mockResolvedValue(true);
    mockPromoteBacklogForTheme.mockResolvedValue(2);

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockPromoteBacklogForTheme).toHaveBeenCalledWith(1);
    expect(mockMarkSelfRefillSucceeded).toHaveBeenCalledWith(1, expect.any(Date));
    expect(mockLogCycleEvent).toHaveBeenCalledWith(
      'backlog.refill',
      expect.objectContaining({ created: 2 }),
    );
    expect(mockThemeAutoRunUpdateMany).not.toHaveBeenCalled();
    expect(mockNotifyAllDone).not.toHaveBeenCalled();
  });

  it('goes idle-but-armed (idleSince recorded) when all_done and the backlog yields nothing', async () => {
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });
    mockShouldRefillBacklogNow.mockResolvedValue(true);
    mockPromoteBacklogForTheme.mockResolvedValue(0);

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockThemeAutoRunUpdateMany).toHaveBeenCalledWith({
      where: { themeId: 1 },
      data: { status: 'idle', enabled: true, currentTaskId: null, idleSince: expect.any(Date) },
    });
    expect(mockMarkSelfRefillSucceeded).not.toHaveBeenCalled();
    expect(mockNotifyAllDone).toHaveBeenCalledWith(1);
  });

  it('attaches refillSkippedReason to theme.idle when the gate held the refill', async () => {
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });
    mockShouldRefillBacklogNow.mockResolvedValue(false);
    mockGetIdleStopMinutes.mockResolvedValue(0); // disabled → reason falls through to the window check
    mockGetSelfRefillWindowStart.mockResolvedValue('');

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockLogCycleEvent).toHaveBeenCalledWith(
      'theme.idle',
      expect.objectContaining({
        cause: 'all_done_backlog_empty',
        refillSkippedReason: 'outside_window',
      }),
    );
  });

  it('treats a rejected backlog promotion as zero created (caught) and still idles', async () => {
    mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });
    mockShouldRefillBacklogNow.mockResolvedValue(true);
    mockPromoteBacklogForTheme.mockImplementation(() =>
      Promise.reject(new Error('backlog svc down')),
    );

    await internal(scheduler).advanceTheme(1, null, 'priority', 0, null);

    expect(mockThemeAutoRunUpdateMany).toHaveBeenCalled();
    expect(mockNotifyAllDone).toHaveBeenCalledWith(1);
  });
});
