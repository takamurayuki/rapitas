/**
 * TickReentryGuard
 *
 * Keeps an interval-driven async tick from running on top of itself. NOT a
 * queue: a skipped tick is dropped, the next interval covers it.
 */
import { createLogger } from '../../../../config/logger';

const log = createLogger('theme-auto-run-scheduler');

/**
 * A tick running longer than this no longer blocks the next one: one `await`
 * that never settles would otherwise stop auto-run for good.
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
  let current: { startedAt: number } | null = null;

  return async () => {
    // No await between this check and the claim below, so two calls cannot both pass.
    const startedAt = now();
    if (current) {
      const runningMs = startedAt - current.startedAt;
      if (runningMs <= STALE_TICK_MS) return false;
      warn({ runningMs }, '[ThemeAutoRunScheduler] Previous tick is stuck — starting another');
    }
    const mine = { startedAt };
    current = mine;
    try {
      await run();
      return true;
    } finally {
      // A stale tick finishing late must not release its successor's claim.
      if (current === mine) current = null;
    }
  };
}
