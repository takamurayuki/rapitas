/**
 * IssueTaskScheduler
 *
 * Runs the issue-to-task sync at startup and then periodically.
 * It is NOT responsible for what the sync does (see github-issues/issue-task-sync.ts).
 */
import { createLogger } from '../../config/logger';
import { syncIssuesToTasks, type IssueTaskDeps } from '../github-issues/issue-task-sync';

const logger = createLogger('issue-task-scheduler');
const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;

let timer: NodeJS.Timeout | null = null;
let running = false;
let generation = 0;

/**
 * Start the scheduler: one run now, then every interval. A second start is ignored.
 *
 * @param intervalMs - Interval in ms / 間隔
 * @param deps - Sync collaborators (tests swap gh/DB here; production uses the defaults) / 同期の依存
 */
export function startIssueTaskScheduler(
  intervalMs: number = DEFAULT_INTERVAL_MS,
  deps?: IssueTaskDeps,
): void {
  if (timer) return;
  let busy = false;
  const myGeneration = ++generation;
  const isCancelled = (): boolean => generation !== myGeneration || !timer;
  const tick = (): void => {
    // Re-checked on every tick: a stop must silence a cycle already queued.
    if (!timer || busy) return;
    busy = true;
    void syncIssuesToTasks(deps, isCancelled)
      .catch((err) => logger.error({ err }, 'issue task cycle failed'))
      .finally(() => {
        busy = false;
      });
  };
  running = true;
  timer = setInterval(tick, intervalMs);
  tick();
}

/** Stop the scheduler; later ticks do nothing. */
export function stopIssueTaskScheduler(): void {
  generation++;
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
}

/** @returns True while started / 起動中か */
export function isIssueTaskSchedulerRunning(): boolean {
  return running;
}
