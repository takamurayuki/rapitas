/**
 * reader-stats-log
 *
 * Logs, once a period, how many PowerShell processes this process's table reads
 * started and how many reads timed out. Not responsible for counting
 * (scripts/process-kill/table/reader-stats.cjs) or for any read.
 */
import {
  getReaderStats,
  isPersistentReaderEnabled,
  type ReaderStats,
} from '../../../../scripts/process-kill/table/persistent-reader.cjs';
import { createLogger } from '../../../config/logger';

const INTERVAL_MS = 60_000;

/** Seams for tests; production uses the defaults. */
export interface ReaderStatsLogDeps {
  schedule?: (fn: () => void, ms: number) => { unref?: () => void };
  read?: () => ReaderStats;
  info?: (fields: Record<string, number>, message: string) => void;
  enabled?: () => boolean;
  intervalMs?: number;
}

let timer: { unref?: () => void } | null = null;

/**
 * Start the periodic log. The counters live per process, so the server and the
 * agent worker each log their own.
 *
 * @param deps - Test seams / テスト用の差し替え
 * @returns Whether this call started the log / この呼び出しで開始したら true
 */
export function startReaderStatsLog(deps: ReaderStatsLogDeps = {}): boolean {
  const enabled = deps.enabled ?? isPersistentReaderEnabled;
  if (timer || !enabled()) return false;
  const read = deps.read ?? getReaderStats;
  let info = deps.info;
  if (!info) {
    const logger = createLogger('process-reader-stats');
    info = (fields, message) => logger.info(fields, message);
  }
  const schedule = deps.schedule ?? ((fn, ms) => setInterval(fn, ms));
  let previous = read();
  timer = schedule(() => {
    const current = read();
    const counts = Object.fromEntries(
      Object.entries(current).map(([key, value]) => [
        key,
        value - previous[key as keyof ReaderStats],
      ]),
    );
    previous = current;
    info({ ...counts, pid: process.pid }, 'Process reader launch counts');
  }, deps.intervalMs ?? INTERVAL_MS);
  timer.unref?.();
  return true;
}

/** Stop the log so that it can be started again (tests). */
export function stopReaderStatsLog(): void {
  if (timer) clearInterval(timer as ReturnType<typeof setInterval>);
  timer = null;
}
