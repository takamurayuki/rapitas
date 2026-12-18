/**
 * theme-auto-run-scheduler.idle-hold.test
 *
 * Entry-point tests for task 1991: tick() must reach the idle judgement, hold a
 * theme that waits for an answer, and resume it once the answer arrives.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import {
  ThemeAutoRunScheduler,
  internal,
  resetSchedulerSingleton,
  resetAllMocks,
  makeState,
  mockFindByStatuses,
  mockTaskCount,
  mockResumeTransition,
  mockThemeAutoRunUpdateMany,
  mockStopThemeForIdleTimeout,
  resumedThemes,
  mockAttemptCriticalConcernBypass,
} from './theme-auto-run-scheduler.test-support';

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

/** Answers task.count by query shape: the awaiting-answer count vs the eligible count. */
function taskCounts({ awaiting, eligible }: { awaiting: number; eligible: number }) {
  mockTaskCount.mockImplementation((...args: unknown[]) => {
    const where = (args[0] as { where: { workflowStatus?: unknown } }).where;
    return Promise.resolve(where.workflowStatus === 'awaiting_question' ? awaiting : eligible);
  });
}

async function tick(): Promise<void> {
  const scheduler = internal(ThemeAutoRunScheduler.getInstance()) as unknown as {
    running: boolean;
    tick: () => Promise<void>;
  };
  scheduler.running = true;
  await scheduler.tick();
}

beforeEach(() => {
  resetAllMocks();
  resetSchedulerSingleton();
});

describe('tick — idle themes waiting for an answer (task 1991)', () => {
  // NOTE: "Nothing was stopped" alone also holds when tick() skips idle themes or
  // the judgement returns before reading, so both rows require the two reads and
  // the branch each verdict takes. Only `awaiting` differs between the rows.
  it.each([
    { name: 'tick holds an expired theme with an awaiting task', awaiting: 1, stops: 0, probes: 1 },
    { name: 'tick stops an expired theme with no awaiting task', awaiting: 0, stops: 1, probes: 0 },
  ])('$name', async ({ awaiting, stops, probes }) => {
    mockFindByStatuses.mockResolvedValue([
      makeState({ themeId: 7, status: 'idle', idleSince: minutesAgo(61) }),
    ]);
    taskCounts({ awaiting, eligible: 0 });

    await tick();

    const reads = (mockTaskCount.mock.calls as unknown[][]).map(
      (call) => (call[0] as { where: { workflowStatus?: unknown } }).where,
    );
    expect(reads).toEqual([
      expect.objectContaining({ themeId: 7, workflowStatus: 'awaiting_question' }),
      expect.objectContaining({ themeId: 7, status: { in: ['todo', 'in-progress'] } }),
    ]);
    expect(mockStopThemeForIdleTimeout).toHaveBeenCalledTimes(stops);
    expect(mockAttemptCriticalConcernBypass).toHaveBeenCalledTimes(probes);
    expect(resumedThemes()).toEqual([]);
  });

  it('tick resumes an idle theme after an answer', async () => {
    mockFindByStatuses.mockResolvedValue([
      makeState({ themeId: 7, status: 'idle', idleSince: minutesAgo(10) }),
    ]);
    taskCounts({ awaiting: 0, eligible: 1 });
    mockResumeTransition.mockResolvedValueOnce({ createdAt: new Date() });
    mockThemeAutoRunUpdateMany.mockResolvedValueOnce({ count: 1 });

    await tick();

    expect(mockThemeAutoRunUpdateMany).toHaveBeenCalledWith({
      where: { themeId: 7, enabled: true, status: 'idle', idleStoppedAt: null },
      data: expect.objectContaining({ status: 'running', idleSince: null, lastError: null }),
    });
  });
});
