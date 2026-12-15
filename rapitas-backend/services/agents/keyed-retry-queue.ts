/**
 * keyed-retry-queue
 *
 * In-process deferred retry, coalesced per key, with capped exponential
 * backoff, that keeps retrying until the job reports it is done. Used where a
 * write must eventually be verified and must not depend on some unrelated
 * later event to trigger it (session-cost-totals). Not responsible for
 * persistence across restarts.
 *
 * A cause that never clears stays bounded: only `maxActive` keys hold a retry
 * slot, at most `maxActive` jobs run at once (timers and flush together, never
 * two for one key), a key that failed `maxRetries` times in a row gives its slot up and
 * rests, and the rest wait in order. No key is ever dropped.
 */
import { createLogger } from '../../config/logger';

const log = createLogger('agents:keyed-retry-queue');

/** Keys a queue is expected to hold at most; callers that can wait should honor it. */
export const DEFAULT_MAX_PENDING = 100;
/** Failures in a row before a key rests (about 51 s of the shared queue's backoff). */
const DEFAULT_MAX_RETRIES = 10;
/** How long a rested key does nothing before it queues for a slot again. */
const DEFAULT_REST_MS = 5 * 60_000;
/** Keys retrying at once, so a mass failure cannot occupy every DB connection. */
const DEFAULT_MAX_ACTIVE = 20;
/** Registrations past the cap between two records, so a storm does not flood the log. */
const OVER_CAP_RECORD_EVERY = 100;

/** A retry job: resolves true when it must run again, false when done. */
export type RetryJob = () => Promise<boolean>;

/** Options of a keyed retry queue. */
export interface KeyedRetryQueueOptions<K> {
  /** First delay; doubles on each retry. */
  baseMs: number;
  /** Upper bound of the delay. */
  maxMs: number;
  /** Called every 10 retries of one key that is still pending. */
  onStillPending?: (key: K, retries: number) => void;
  /** Called when a job throws (it is retried). */
  onError?: (key: K, err: unknown) => void;
  /** Size past which registrations are recorded (never refused). Default 100. */
  maxPending?: number;
  /** Failures in a row before a key rests. Default 10. */
  maxRetries?: number;
  /** Length of a rest. Default 5 minutes. */
  restMs?: number;
  /** Keys holding a retry slot, and jobs running, at once. Default 20. */
  maxActive?: number;
  /** Records the first registration past `maxPending`, then every 100th. */
  onOverCap?: (key: K, size: number) => void;
}

/** Handle of a keyed retry queue. */
export interface KeyedRetryQueue<K> {
  /** Queue `job` for `key` unless one is already pending (the pending one covers it). */
  schedule(key: K, job: RetryJob): void;
  /**
   * Run every pending job now (waiting and resting ones too), `maxActive` at a
   * time, repeating until none is left (or `maxRounds`, or `shouldStop()`
   * turns true — checked before each batch and after waiting for a slot, so
   * jobs in flight finish but no new one starts). A job already running is
   * awaited, not started again.
   */
  flush(maxRounds?: number, shouldStop?: () => boolean): Promise<void>;
  /** Number of pending keys. */
  size(): number;
}

type Entry = {
  job: RetryJob;
  /** Failures ever; drives the backoff, so a rest does not reset it. */
  retries: number;
  /** Failures since the last rest. */
  streak: number;
  /** 'active' holds a slot (timer armed or job running). */
  state: 'active' | 'waiting' | 'resting';
  timer?: ReturnType<typeof setTimeout>;
  /** The run in progress, if any. */
  run?: Promise<void>;
};

/**
 * Create a keyed retry queue.
 *
 * @param opts - Backoff, bounds and logging hooks / バックオフ・上限・ログ用フック
 * @returns The queue handle / キューのハンドル
 */
export function createKeyedRetryQueue<K>(opts: KeyedRetryQueueOptions<K>): KeyedRetryQueue<K> {
  const maxPending = opts.maxPending ?? DEFAULT_MAX_PENDING;
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const restMs = opts.restMs ?? DEFAULT_REST_MS;
  const maxActive = opts.maxActive ?? DEFAULT_MAX_ACTIVE;
  const onOverCap =
    opts.onOverCap ??
    ((key: K, size: number) => log.warn({ key, size, maxPending }, 'Retry queue is over its cap'));
  const pending = new Map<K, Entry>();
  /** Keys waiting for a slot, oldest first (Set keeps insertion order). */
  const waiting = new Set<K>();
  /** Runs in progress, whether a timer or flush started them. */
  const runs = new Set<Promise<void>>();
  let active = 0;
  let overCap = 0;

  const setTimer = (entry: Entry, ms: number, fire: () => void) => {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(fire, ms);
    // Never keep the process alive just for a retry.
    (entry.timer as { unref?: () => void }).unref?.();
  };

  const arm = (key: K, entry: Entry): void =>
    setTimer(entry, Math.min(opts.baseMs * 2 ** entry.retries, opts.maxMs), () => {
      // A flush holds this key or every slot: come back later, nothing counted.
      if (entry.run || runs.size >= maxActive) arm(key, entry);
      else void start(key, entry);
    });

  const promote = () => {
    for (const key of waiting) {
      if (active >= maxActive) return;
      const entry = pending.get(key)!;
      waiting.delete(key);
      entry.state = 'active';
      active++;
      arm(key, entry);
    }
  };

  const remove = (key: K, entry: Entry) => {
    clearTimeout(entry.timer);
    pending.delete(key);
    waiting.delete(key);
    if (entry.state === 'active') active--;
    if (pending.size <= maxPending) overCap = 0;
    promote();
  };

  const rest = (key: K, entry: Entry) => {
    entry.state = 'resting';
    active--;
    setTimer(entry, restMs, () => {
      if (pending.get(key) !== entry) return;
      entry.state = 'waiting';
      entry.streak = 0;
      waiting.add(key);
      promote();
    });
    promote();
  };

  const execute = async (key: K, entry: Entry): Promise<void> => {
    const state = entry.state;
    // A waiting or resting key (flush only) keeps its place and its rest timer.
    if (state === 'active') clearTimeout(entry.timer);
    let again: boolean;
    try {
      again = await entry.job();
    } catch (err) {
      opts.onError?.(key, err);
      again = true;
    }
    // Never act on a result for an entry that is no longer the registered one.
    if (pending.get(key) !== entry) return;
    if (!again) return remove(key, entry);
    if (state !== 'active' || entry.state !== 'active') return;
    entry.retries++;
    entry.streak++;
    if (entry.retries % 10 === 0) opts.onStillPending?.(key, entry.retries);
    if (entry.streak >= maxRetries) rest(key, entry);
    else arm(key, entry);
  };

  const start = (key: K, entry: Entry): Promise<void> => {
    const run: Promise<void> = execute(key, entry).finally(() => {
      entry.run = undefined;
      runs.delete(run);
    });
    entry.run = run;
    runs.add(run);
    return run;
  };

  const flushKey = async (key: K, shouldStop?: () => boolean): Promise<void> => {
    for (let waited = false; ; waited = true) {
      const entry = pending.get(key);
      if (!entry) return;
      if (entry.run) return entry.run;
      if (runs.size < maxActive) {
        if (waited && shouldStop?.()) return;
        return start(key, entry);
      }
      await Promise.race(runs);
    }
  };

  return {
    schedule(key, job) {
      if (pending.has(key)) return;
      pending.set(key, { job, retries: 0, streak: 0, state: 'waiting' });
      waiting.add(key);
      promote();
      // NOTE: Accepted even past the cap: refusing would lose a write that
      // still needs verification, and most callers cannot come back later.
      if (pending.size > maxPending && overCap++ % OVER_CAP_RECORD_EVERY === 0) {
        onOverCap(key, pending.size);
      }
    },
    async flush(maxRounds = 100, shouldStop) {
      for (let round = 0; round < maxRounds && pending.size > 0 && !shouldStop?.(); round++) {
        const keys = [...pending.keys()];
        for (let i = 0; i < keys.length && !shouldStop?.(); i += maxActive) {
          await Promise.all(keys.slice(i, i + maxActive).map((k) => flushKey(k, shouldStop)));
        }
      }
    },
    size: () => pending.size,
  };
}
