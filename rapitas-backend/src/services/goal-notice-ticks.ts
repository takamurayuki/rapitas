/**
 * goal-notice-ticks
 *
 * The goal checks the behavior scheduler runs every minute. Each keeps its own
 * send records, so repeating them never repeats a notice.
 */
import { createLogger } from '../../config/logger';

const log = createLogger('goal-notice-ticks');

/**
 * Run the due-date notices (from 9:00, so tasks added later in the day are still
 * announced) and the weekly review (it applies its own window). Never throws; a
 * failure of one does not skip the other.
 *
 * @param now - Time of the tick / 定時処理の時刻
 */
export async function runGoalMinuteTicks(now: Date): Promise<void> {
  if (now.getHours() >= 9) {
    await import('../../services/goals/goal-task-notice')
      .then(({ notifyDueGoalTasks }) => notifyDueGoalTasks(now))
      .catch((err: Error) => {
        log.error({ err }, '[BehaviorScheduler] Goal task due check failed');
      });
  }
  await import('../../services/goals/goal-weekly-review')
    .then(({ sendGoalWeeklyReviews }) => sendGoalWeeklyReviews(now))
    .catch((err: Error) => {
      log.error({ err }, '[BehaviorScheduler] Goal weekly review failed');
    });
}
