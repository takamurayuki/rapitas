/**
 * process-snapshot/snapshot-feed
 *
 * Reads the process table once per 30s for every listener in this process
 * (descendant trackers and resource samplers) and hands each the same result.
 * Not responsible for what the listeners do with it, or for the one-off
 * synchronous reads taken at teardown.
 *
 * Why: each agent CLI used to read the machine-wide table on its own timer,
 * with a synchronous PowerShell call, plus one `cmd` + `tasklist /v` per
 * sample. On Windows every launch pays Defender (AMSI) and console setup, so
 * four agents cost ~280 launches per 10 minutes (task 1578, 2026-11-30).
 */
import { createLogger } from '../../../config/logger';
import { readResourceSnapshot, type ResourceSnapshotEntry } from './snapshot-reader';

const logger = createLogger('process-snapshot-feed');

/** Period between shared reads. */
export const SNAPSHOT_FEED_INTERVAL_MS = 30_000;

/** Receives every successful read. */
export type SnapshotListener = (snapshot: ResourceSnapshotEntry[]) => void;

/** Runs `fn` every `intervalMs`; returns a cancel function. */
export type SnapshotSchedule = (fn: () => void, intervalMs: number) => () => void;

function defaultSchedule(fn: () => void, intervalMs: number): () => void {
  const timer = setInterval(fn, intervalMs);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

let read: () => Promise<ResourceSnapshotEntry[]> = readResourceSnapshot;
let schedule: SnapshotSchedule = defaultSchedule;
const listeners = new Set<SnapshotListener>();
let cancelPeriod: (() => void) | null = null;
/** Bumped on every restart from zero listeners; results of older generations are dropped. */
let generation = 0;
let inFlightGeneration: number | null = null;
const pendingReads = new Set<Promise<void>>();

function deliver(snapshot: ResourceSnapshotEntry[], audience: SnapshotListener[]): void {
  // `audience` is a copy, and a listener may unsubscribe others while we iterate.
  for (const listener of audience) {
    if (!listeners.has(listener)) continue;
    try {
      listener(snapshot);
    } catch (err) {
      logger.debug({ err }, '[snapshot-feed] listener failed');
    }
  }
}

function readNow(gen: number): void {
  if (gen !== generation || listeners.size === 0) return;
  // Checked and set in the same synchronous section, so two periods never overlap a read.
  if (inFlightGeneration === gen) return;
  inFlightGeneration = gen;
  const task = (async () => {
    try {
      // One microtask first, so a tracker and a sampler subscribing for the same
      // agent in one synchronous section both belong to the first read.
      await Promise.resolve();
      if (gen !== generation || listeners.size === 0) return;
      // Only listeners present when the read starts receive it: a later one's
      // process may be missing, or its PID still held by a previous process.
      const audience = [...listeners];
      const snapshot = await read();
      if (gen === generation) deliver(snapshot, audience);
    } catch (err) {
      // Listeners keep their previous values; the next period tries again.
      logger.debug({ err }, '[snapshot-feed] process table read failed');
    } finally {
      if (inFlightGeneration === gen) inFlightGeneration = null;
    }
  })();
  pendingReads.add(task);
  void task.finally(() => pendingReads.delete(task));
}

/**
 * Receive the shared process table. The first listener (from none) triggers an
 * immediate read, which also reaches listeners added in the same synchronous
 * section; later listeners wait for the next read to start, because a table
 * read earlier predates their process.
 *
 * @param listener - Called with each successful read / 取得ごとに呼ばれる
 * @returns Unsubscribe; idempotent / 購読解除（冪等）
 */
export function subscribeProcessSnapshots(listener: SnapshotListener): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && !cancelPeriod) {
    generation += 1;
    const gen = generation;
    cancelPeriod = schedule(() => readNow(gen), SNAPSHOT_FEED_INTERVAL_MS);
    readNow(gen);
  }
  return () => {
    if (!listeners.delete(listener)) return;
    if (listeners.size === 0 && cancelPeriod) {
      cancelPeriod();
      cancelPeriod = null;
    }
  };
}

/** Wait for every read in flight to settle (tests). */
export async function flushSnapshotFeed(): Promise<void> {
  while (pendingReads.size > 0) await Promise.allSettled([...pendingReads]);
}

/**
 * Replace the reader or the scheduler (tests).
 *
 * @param opts.read - Table reader / 一覧の読み取り
 * @param opts.schedule - Period scheduler / 周期のスケジューラ
 */
export function configureSnapshotFeed(
  opts: { read?: () => Promise<ResourceSnapshotEntry[]>; schedule?: SnapshotSchedule } = {},
): void {
  if (opts.read) read = opts.read;
  if (opts.schedule) schedule = opts.schedule;
}

/** Drop every listener and restore the real reader and scheduler (tests). */
export function resetSnapshotFeed(): void {
  cancelPeriod?.();
  cancelPeriod = null;
  listeners.clear();
  generation += 1;
  inFlightGeneration = null;
  // Forgotten, not awaited: a test may leave a read that never settles.
  pendingReads.clear();
  read = readResourceSnapshot;
  schedule = defaultSchedule;
}
