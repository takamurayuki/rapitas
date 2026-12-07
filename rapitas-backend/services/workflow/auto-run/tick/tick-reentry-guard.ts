/**
 * TickReentryGuard
 *
 * Keeps an interval-driven async tick from running on top of itself. NOT a
 * queue: a skipped tick is dropped, the next interval covers it.
 */
import { createLogger } from '../../../../config/logger';

const log = createLogger('theme-auto-run-scheduler');

/**
 * How often an unfinished tick is reported. It still blocks the next one.
 *
 * NOTE: A tick past this used to be abandoned and a new one started. Nothing
 * stops the old one, so the two ran side by side and more piled up every period
 * (task 1839). An `await` that never settles now halts auto-run until a restart;
 * the repeated warning is how that gets noticed.
 */
export const STALE_TICK_MS = 5 * 60 * 1000;

/** Replaceable side effects of the guard. */
export interface TickGuardDeps {
  now?: () => number;
  warn?: (entry: { runningMs: number }, message: string) => void;
}

/**
 * Wrap a tick so that only one runs at a time.
 *
 * @param run - The tick / 1回分の見回り
 * @param deps - Clock and warning sink / 時計と警告の出力先
 * @returns A function resolving to true when it ran the tick, false when it skipped
 *   / 実行したら true、飛ばしたら false を返す関数
 * @throws Whatever `run` rejects with, after releasing the guard / run の例外
 */
export function createTickGuard(
  run: () => Promise<void>,
  deps: TickGuardDeps = {},
): () => Promise<boolean> {
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((entry, message) => log.warn(entry, message));
  let current: { startedAt: number; warnAfterMs: number } | null = null;

  return async () => {
    // No await between this check and the claim below, so two calls cannot both pass.
    const startedAt = now();
    if (current) {
      const runningMs = startedAt - current.startedAt;
      if (runningMs > current.warnAfterMs) {
        // The next period boundary, so a long gap between calls is not replayed.
        current.warnAfterMs = (Math.floor(runningMs / STALE_TICK_MS) + 1) * STALE_TICK_MS;
        warn(
          { runningMs },
          '[ThemeAutoRunScheduler] Previous tick is still running — not starting another',
        );
      }
      return false;
    }
    current = { startedAt, warnAfterMs: STALE_TICK_MS };
    try {
      await run();
      return true;
    } finally {
      current = null;
    }
  };
}
