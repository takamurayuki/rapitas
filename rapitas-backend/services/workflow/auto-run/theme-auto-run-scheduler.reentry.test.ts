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
  mockLogWarn,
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

const READ_COST_MS = 100;

/**
 * A one-at-a-time resource, like a busy database writer, on a virtual clock.
 * `use` resolves to how long the job waited for the jobs queued before it.
 */
function serialResource() {
  let clockMs = 0;
  let tail: Promise<number> = Promise.resolve(0);
  return (costMs: number): Promise<number> => {
    const turn = tail.then(() => {
      const startedAt = clockMs;
      clockMs += costMs;
      return startedAt;
    });
    tail = turn;
    return turn;
  };
}

describe('scheduler tick re-entry', () => {
  it('a tick that is still running is not started again', async () => {
    const use = serialResource();
    mockFindByStatuses.mockImplementation(() => use(READ_COST_MS).then(() => []));
    const scheduler = ThemeAutoRunScheduler.getInstance();
    try {
      scheduler.start(false);
      poll();
      poll();
      // A request arriving now queues behind every tick read already issued.
      const requestWait = use(0);

      expect(mockFindByStatuses).toHaveBeenCalledTimes(1);
      // One read, not the three the overlapping ticks used to put in front of it.
      expect(await requestWait).toBe(READ_COST_MS);

      await Bun.sleep(5);
      // NOTE: The driver keeps tick starts 12 s apart (task 1581), so the next
      // one is due only once that gap has passed.
      const later = Date.now() + 60_000;
      const clockSpy = spyOn(Date, 'now').mockImplementation(() => later);
      try {
        poll();
        expect(mockFindByStatuses).toHaveBeenCalledTimes(2);
        await Bun.sleep(5);
      } finally {
        clockSpy.mockRestore();
      }
    } finally {
      scheduler.stop();
    }
  });

  it('a tick takes less time than it would with ticks overlapping', async () => {
    // Every call below is issued at virtual time 0, so the time a tick's read
    // finishes is how long that tick took.
    const use = serialResource();
    const tickMs: number[] = [];
    mockFindByStatuses.mockImplementation(() =>
      use(READ_COST_MS).then((startedAt) => {
        tickMs.push(startedAt + READ_COST_MS);
        return [];
      }),
    );
    // Control: what three ticks cost each when they are all in flight at once.
    const overlapping = serialResource();
    const overlappingTickMs = await Promise.all(
      [1, 2, 3].map(async () => (await overlapping(READ_COST_MS)) + READ_COST_MS),
    );

    const scheduler = ThemeAutoRunScheduler.getInstance();
    try {
      scheduler.start(false);
      poll();
      poll();
      await Bun.sleep(5);

      expect(overlappingTickMs).toEqual([100, 200, 300]);
      expect(tickMs).toEqual([READ_COST_MS]);
      expect(Math.max(...tickMs)).toBeLessThan(Math.max(...overlappingTickMs));
    } finally {
      scheduler.stop();
    }
  });

  it('a hung tick is warned and not restarted by the timer', async () => {
    let now = 1_000_000;
    // Before getInstance(): the guard takes its clock when the scheduler is built.
    const clockSpy = spyOn(Date, 'now').mockImplementation(() => now);
    let finish: () => void = () => {};
    mockFindByStatuses.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([]);
        }),
    );
    const warnings = () =>
      (mockLogWarn.mock.calls as unknown as Array<[unknown, string]>).filter(([, message]) =>
        String(message).includes('still running'),
      );
    const scheduler = ThemeAutoRunScheduler.getInstance();
    try {
      scheduler.start(false);
      const fiveMinutes = 5 * 60 * 1000;
      for (const periods of [1, 2]) {
        now = 1_000_000 + periods * fiveMinutes + 1;
        poll();
        poll();
        expect(mockFindByStatuses).toHaveBeenCalledTimes(1);
        expect(warnings()).toHaveLength(periods);
      }

      finish();
      await Bun.sleep(5);
      poll();
      expect(mockFindByStatuses).toHaveBeenCalledTimes(2);
      finish();
      await Bun.sleep(5);
    } finally {
      scheduler.stop();
      clockSpy.mockRestore();
    }
  });
});
