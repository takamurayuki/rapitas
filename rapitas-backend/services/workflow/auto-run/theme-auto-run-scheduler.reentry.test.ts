/**
 * theme-auto-run-scheduler.reentry.test
 *
 * The timer must not start a tick on top of one that is still running. Driven
 * through start(), the production entry, with the poll timer captured.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  ThemeAutoRunScheduler,
  resetSchedulerSingleton,
  resetAllMocks,
  mockFindByStatuses,
} from './theme-auto-run-scheduler.test-support';

let poll: () => void = () => {};
let timerSpy: { mockRestore: () => void };

beforeEach(() => {
  resetAllMocks();
  resetSchedulerSingleton();
  timerSpy = spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void) => {
    poll = callback;
    return 0;
  }) as unknown as typeof setInterval);
});

afterEach(() => timerSpy.mockRestore());

/** The state read as a one-at-a-time resource, like a busy database writer. */
function serialStateRead() {
  const waiting: Array<() => void> = [];
  let tail: Promise<unknown> = Promise.resolve();
  const queue = { depth: 0 };
  mockFindByStatuses.mockImplementation(() => {
    queue.depth += 1;
    const turn = tail.then(() => new Promise<void>((done) => waiting.push(done)));
    tail = turn;
    return turn.then(() => {
      queue.depth -= 1;
      return [];
    });
  });
  const finishOne = async () => {
    await Bun.sleep(1);
    waiting.shift()?.();
    await Bun.sleep(5);
  };
  return { queue, finishOne };
}

describe('scheduler tick re-entry', () => {
  it('a tick that is still running is not started again', async () => {
    const { queue, finishOne } = serialStateRead();
    const scheduler = ThemeAutoRunScheduler.getInstance();
    try {
      scheduler.start(false);
      poll();
      poll();

      expect(mockFindByStatuses).toHaveBeenCalledTimes(1);
      // Work a later request on the same resource would have to wait behind.
      expect(queue.depth).toBe(1);

      await finishOne();
      poll();
      expect(mockFindByStatuses).toHaveBeenCalledTimes(2);
      await finishOne();
    } finally {
      scheduler.stop();
    }
  });
});
