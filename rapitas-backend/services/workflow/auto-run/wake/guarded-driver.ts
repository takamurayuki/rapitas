/**
 * guarded-driver
 *
 * The scheduler's tick driver with the hung-tick warning attached. The driver
 * already runs one tick at a time; the guard is kept for its report of a tick
 * that never ends (task 1839), which the driver alone would wait on in silence.
 */
import { createTickGuard } from '../tick/tick-reentry-guard';
import { FALLBACK_TICK_MS, TickDriver } from './tick-driver';

/**
 * @param tick - One scheduler tick / 1回分の見回り
 * @param minGapMs - Minimum time between two tick starts / 見回りの最小間隔
 * @returns The driver; a tick wanted while one is still running reaches the guard,
 *   which warns once per stale period / 駆動役（実行中の要求は重なり防止へ届き、警告になる）
 */
export function createGuardedDriver(tick: () => Promise<void>, minGapMs: number): TickDriver {
  // NOTE: True only while the tick itself runs. The guard lets go of a finished tick a few
  // microtasks before the driver does; a wake in that window used to reach the guard through
  // onBusy, find it free and start a tick at once, skipping the minimum gap. While this flag is
  // set the guard is always held, so the call below can only report, never start.
  let inTick = false;
  const guarded = createTickGuard(async () => {
    inTick = true;
    try {
      await tick();
    } finally {
      inTick = false;
    }
  });
  return new TickDriver(
    async () => {
      await guarded();
    },
    {
      fallbackMs: FALLBACK_TICK_MS,
      minGapMs,
      onBusy: () => {
        if (inTick) void guarded();
      },
    },
  );
}
