/**
 * goal-notice-ticks.test
 *
 * The production entry of the 14-day screen usage follow-up (#2285): the minute tick the
 * behavior scheduler runs calls it at any hour, and a failing neighbour does not skip it.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

const askScreenUsageFollowups = mock(async (_now: Date) => undefined);
mock.module('../../services/goals/screen-usage-notice', () => ({ askScreenUsageFollowups }));
const notifyDueGoalTasks = mock(async (_now: Date) => undefined);
mock.module('../../services/goals/goal-task-notice', () => ({ notifyDueGoalTasks }));
const sendGoalWeeklyReviews = mock(async (_now: Date) => undefined);
mock.module('../../services/goals/goal-weekly-review', () => ({ sendGoalWeeklyReviews }));

const { runGoalMinuteTicks } = await import('./goal-notice-ticks');

beforeEach(() => {
  for (const m of [askScreenUsageFollowups, notifyDueGoalTasks, sendGoalWeeklyReviews]) {
    m.mockClear();
  }
});

describe('runGoalMinuteTicks', () => {
  it.each([3, 10])('runs the screen usage follow-up at %p o clock', async (hour) => {
    const now = new Date(2026, 11, 24, hour, 0);
    await runGoalMinuteTicks(now);
    expect(askScreenUsageFollowups).toHaveBeenCalledTimes(1);
    expect(askScreenUsageFollowups.mock.calls[0][0]).toBe(now);
  });

  it('still runs it when the other checks fail, and never throws', async () => {
    notifyDueGoalTasks.mockImplementationOnce(async () => {
      throw new Error('due failed');
    });
    sendGoalWeeklyReviews.mockImplementationOnce(async () => {
      throw new Error('weekly failed');
    });
    askScreenUsageFollowups.mockImplementationOnce(async () => {
      throw new Error('usage failed');
    });
    await expect(runGoalMinuteTicks(new Date(2026, 11, 24, 10))).resolves.toBeUndefined();
    expect(askScreenUsageFollowups).toHaveBeenCalledTimes(1);
  });
});
