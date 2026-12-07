/**
 * Verification Job In-flight Registry
 *
 * Remembers which measurements (taskId + fingerprint) are running in this
 * process so a later request waits for one instead of starting another.
 * In memory on purpose: only this process runs them, and a restart ends them.
 * Not responsible for running the gate or writing job records.
 */
import type { VerificationResult } from '../agents/verification/automated-verifier';
import type { VerificationJobOutcome } from './verification-job-record';

/**
 * How long a request waits for a running measurement before measuring itself.
 * An object so tests can shorten it; not an env variable.
 */
export const inflightLimits = {
  // Measured runs average 6-9 min; shorter than the verifier's 20 min context
  // limit and the 30 min stale-job threshold.
  waitMs: 15 * 60 * 1000,
};

/** A confirmed verdict handed from the running measurement to those waiting. */
export interface SharedMeasurement {
  runId: string;
  result: VerificationResult;
  /** The finish record the measuring job wrote. */
  recorded: VerificationJobOutcome;
}

interface Entry {
  since: number;
  done: Promise<SharedMeasurement | null>;
  resolve: (value: SharedMeasurement | null) => void;
}

/** Held by the request that measures; must always be released. */
export interface MeasurementLease {
  /** Offer the verdict to those waiting; ignored unless it is confirmed. */
  publish(measurement: SharedMeasurement): void;
  /** Unregister and wake those waiting. Safe to call more than once. */
  release(): void;
}

/** Either someone else's verdict, or the duty to measure. */
export type Acquired =
  | { shared: SharedMeasurement; lease: null }
  | { shared: null; lease: MeasurementLease | null };

const running = new Map<string, Entry>();
// NOTE: Weak keys, so a job that is begun but never run leaves nothing behind.
const pins = new WeakMap<object, Entry>();
const TIMED_OUT = Symbol('timed-out');

const idOf = (taskId: number, key: string): string => `${taskId}:${key}`;

/**
 * The measurement running for this code, if any.
 *
 * @param taskId - Task / タスクID
 * @param key - Fingerprint of the code / コードの指紋
 * @returns Its entry, or undefined / 走行中の測定
 */
export function peekMeasurement(taskId: number, key: string | null): Entry | undefined {
  return key ? running.get(idOf(taskId, key)) : undefined;
}

/**
 * Note the running measurement as soon as a request knows its fingerprint, so
 * one that ends before the request asks for it is not measured again.
 *
 * @param holder - Object that travels with the request / 要求と一緒に渡るオブジェクト
 * @param taskId - Task / タスクID
 * @param key - Fingerprint of the code / コードの指紋
 */
export function pinMeasurement(holder: object, taskId: number, key: string | null): void {
  const entry = peekMeasurement(taskId, key);
  if (entry) pins.set(holder, entry);
}

async function waitUntil(
  entry: Entry,
  deadline: number,
): Promise<SharedMeasurement | null | typeof TIMED_OUT> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return TIMED_OUT;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), remaining);
  });
  try {
    return await Promise.race([entry.done, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function lead(id: string): MeasurementLease {
  let resolve: Entry['resolve'] = () => {};
  const entry: Entry = {
    since: Date.now(),
    done: new Promise((r) => (resolve = r)),
    resolve: (value) => resolve(value),
  };
  // A request past its wait limit measures beside the registered one.
  if (!running.has(id)) running.set(id, entry);
  let offered: SharedMeasurement | null = null;
  return {
    publish(measurement) {
      const { result } = measurement;
      if (result.unverifiable || result.verdict === 'unknown') return;
      offered = measurement;
    },
    release() {
      // NOTE: Unregister before waking, or a waiter finds this entry again. Only
      // our own: a stuck entry may already have been replaced by a successor.
      if (running.get(id) === entry) running.delete(id);
      entry.resolve(offered);
    },
  };
}

/**
 * Join the running measurement of this code, or become the one that measures.
 * When there is nothing to join, registration happens before the first await,
 * so two simultaneous requests cannot both measure.
 *
 * @param taskId - Task / タスクID
 * @param key - Fingerprint, or null (never joined) / コードの指紋
 * @param holder - Object passed to {@link pinMeasurement} / pin に使ったオブジェクト
 * @returns The shared verdict, or the lease to measure under / 共有された結果か測定の権利
 */
export async function acquireMeasurement(
  taskId: number,
  key: string | null,
  holder?: object,
): Promise<Acquired> {
  if (!key) return { shared: null, lease: null };
  const id = idOf(taskId, key);
  // One deadline per request: joining a successor does not extend it.
  const deadline = Date.now() + inflightLimits.waitMs;
  let entry = (holder && pins.get(holder)) ?? running.get(id);
  while (entry) {
    const outcome = await waitUntil(entry, deadline);
    if (outcome === TIMED_OUT) {
      // Only a stuck one: a successor met with no time left may have just begun.
      const stuck = Date.now() - entry.since >= inflightLimits.waitMs;
      if (stuck && running.get(id) === entry) running.delete(id);
      break;
    }
    if (outcome) return { shared: outcome, lease: null };
    // Unconfirmed or crashed: the first waiter measures, the others join it.
    entry = running.get(id);
  }
  return { shared: null, lease: lead(id) };
}

/**
 * Wait for the running measurement of this code without taking part in it.
 *
 * @param taskId - Task / タスクID
 * @param key - Fingerprint of the code / コードの指紋
 * @returns True when there was one to wait for / 待った場合 true
 */
export async function waitForMeasurement(taskId: number, key: string | null): Promise<boolean> {
  const entry = peekMeasurement(taskId, key);
  if (!entry) return false;
  await waitUntil(entry, Date.now() + inflightLimits.waitMs);
  return true;
}
