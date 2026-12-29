/**
 * Verification Status Wait
 *
 * Reads the `waitSeconds` query of the self-verification status GET and holds
 * the answer until the one job ends or the deadline passes. It does not shape
 * the response and never starts a job.
 */
import type { VerificationJobRecord } from '../../../services/workflow/verification-job-store';

/** Upper bound for `waitSeconds`; larger values are treated as this. */
export const MAX_WAIT_SECONDS = 100;

/** How often the job is re-read while waiting; also the delay after it ends. */
export const POLL_INTERVAL_MS = 1000;

/** Time sources, injectable so tests never wait in real time. */
export interface WaitClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** Real clock used in production. */
export const realWaitClock: WaitClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

// NOTE: The text is matched before converting — `Number('')` is 0 and
// `Number('1e2')` is 100, so converting first would accept values that are not
// plain decimal seconds.
const PLAIN_DECIMAL = /^\d+(\.\d+)?$/;

/**
 * Turn the raw `waitSeconds` query value into whole seconds to wait.
 *
 * @param raw - Query value (string, repeated values as an array, or absent) / クエリの値
 * @returns 0 when absent, non-numeric or not positive; otherwise the value truncated and capped at 100 / 待つ秒数
 */
export function parseWaitSeconds(raw: unknown): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !PLAIN_DECIMAL.test(text)) return 0;
  const seconds = Math.trunc(Number(text));
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(seconds, MAX_WAIT_SECONDS);
}

/**
 * Wait for one job to leave `running`, re-reading it about once a second.
 *
 * Only `await`s between reads, so other requests are never blocked.
 *
 * @param initial - The job as first read / 最初に読んだジョブ
 * @param waitSeconds - Seconds to wait at most (0 = do not wait) / 最大の待ち秒数
 * @param reload - Re-reads the same job; null when it is gone / 同じジョブの再取得
 * @param clock - Time sources / 時間の取得元
 * @returns The first non-running record, or the last one read at the deadline / 終了した記録または期限時点の記録
 * @throws Whatever `reload` throws, so the caller answers as it does for a failed lookup / 再取得の失敗をそのまま投げる
 */
export async function waitForJobEnd(
  initial: VerificationJobRecord,
  waitSeconds: number,
  reload: () => Promise<VerificationJobRecord | null>,
  clock: WaitClock = realWaitClock,
): Promise<VerificationJobRecord> {
  let record = initial;
  if (waitSeconds <= 0) return record;
  const deadline = clock.now() + waitSeconds * 1000;
  while (record.status === 'running') {
    const remaining = deadline - clock.now();
    if (remaining <= 0) break;
    await clock.sleep(Math.min(POLL_INTERVAL_MS, remaining));
    const next = await reload();
    if (!next) break;
    record = next;
  }
  return record;
}
