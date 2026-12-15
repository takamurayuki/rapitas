/**
 * keyed-retry-queue.test
 *
 * The deferred retry behind session-cost-totals must keep retrying a key
 * until its job reports done (even through errors), coalesce per key, and
 * fire on its own timer without anyone calling flush. A cause that never
 * clears must stay bounded in count and rate without losing any key.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createKeyedRetryQueue } from './keyed-retry-queue';
import { installFakeClock, settle, type FakeClock } from './keyed-retry-queue.test-helpers';

describe('createKeyedRetryQueue', () => {
  test('retries until the job reports done, through thrown errors', async () => {
    const onError = mock(() => {});
    const q = createKeyedRetryQueue<number>({ baseMs: 1, maxMs: 2, onError });
    let calls = 0;
    q.schedule(1, async () => {
      calls++;
      if (calls === 2) throw new Error('db down');
      return calls < 4;
    });
    await q.flush();
    expect(calls).toBe(4);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(q.size()).toBe(0);
  });

  test('coalesces: a key already pending keeps its first job', async () => {
    const q = createKeyedRetryQueue<number>({ baseMs: 1, maxMs: 1 });
    const first = mock(async () => false);
    const second = mock(async () => false);
    q.schedule(7, first);
    q.schedule(7, second);
    expect(q.size()).toBe(1);
    await q.flush();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

  test('flush starts no round once shouldStop is true, including the first', async () => {
    const q = createKeyedRetryQueue<number>({ baseMs: 10_000, maxMs: 10_000 });
    let stop = false;
    const job = mock(async () => {
      stop = true;
      return true; // still pending, so a further round would run it again
    });
    q.schedule(1, job);
    await q.flush(5, () => stop);
    expect(job).toHaveBeenCalledTimes(1);
    await q.flush(5, () => true);
    expect(job).toHaveBeenCalledTimes(1);
    expect(q.size()).toBe(1);
  });

  test('runs on its own timer without flush', async () => {
    const q = createKeyedRetryQueue<string>({ baseMs: 5, maxMs: 5 });
    const job = mock(async () => false);
    q.schedule('s', job);
    await Bun.sleep(30);
    expect(job).toHaveBeenCalledTimes(1);
    expect(q.size()).toBe(0);
  });
});

/** The shared recompute queue's backoff (session-cost-totals). */
const BACKOFF = { baseMs: 50, maxMs: 30_000 };
const failing = async () => true;

describe('createKeyedRetryQueue bounds (manual clock)', () => {
  let clock: FakeClock;
  beforeEach(() => {
    clock = installFakeClock();
  });
  afterEach(() => clock.restore());

  test.each([
    [100, 0],
    [101, 1],
  ])('records registrations past maxPending without refusing: %i keys', (keys, records) => {
    const onOverCap = mock((_k: number, _size: number) => {});
    const q = createKeyedRetryQueue<number>({ ...BACKOFF, onOverCap });
    for (let k = 0; k < keys; k++) q.schedule(k, failing);
    expect(q.size()).toBe(keys);
    expect(onOverCap).toHaveBeenCalledTimes(records);
  });

  test('rate limits the over-cap record', () => {
    const onOverCap = mock((_k: number, _size: number) => {});
    const q = createKeyedRetryQueue<number>({ ...BACKOFF, onOverCap });
    for (let k = 0; k < 350; k++) q.schedule(k, failing);
    // The first one past the cap, then every 100th after it.
    expect(onOverCap.mock.calls.map((c) => c[1])).toEqual([101, 201, 301]);
  });

  test.each([
    [20, 20],
    [21, 20],
  ])('arms at most maxActive keys: %i keys -> %i timers', (keys, armed) => {
    const q = createKeyedRetryQueue<number>(BACKOFF);
    for (let k = 0; k < keys; k++) q.schedule(k, failing);
    expect(clock.armed()).toBe(armed);
  });

  test('rests after maxRetries and resumes next round', async () => {
    const q = createKeyedRetryQueue<number>(BACKOFF);
    const at: number[] = [];
    q.schedule(1, async () => {
      at.push(clock.now());
      return true;
    });
    await clock.advanceTo(381_149);
    expect(at).toEqual([50, 150, 350, 750, 1550, 3150, 6350, 12_750, 25_550, 51_150]);
    await clock.advanceTo(381_150);
    expect(at.slice(10)).toEqual([381_150]);
    expect(q.size()).toBe(1);
  });

  test('bounds a 545-key storm in count and rate', async () => {
    const q = createKeyedRetryQueue<number>(BACKOFF);
    let runs = 0;
    const ran = new Set<number>();
    for (let k = 0; k < 545; k++) {
      q.schedule(k, async () => {
        runs++;
        ran.add(k);
        return true;
      });
    }
    expect(clock.armed()).toBe(20);
    await clock.advanceTo(51_150);
    expect(runs).toBe(200);
    expect(ran.size).toBe(20);
    expect(q.size()).toBe(545);
  });

  test('no waiting key starves behind failing ones', async () => {
    const q = createKeyedRetryQueue<number>({ ...BACKOFF, maxActive: 2, maxRetries: 3 });
    const ran = new Set<number>();
    for (let k = 0; k < 9; k++) {
      q.schedule(k, async () => {
        ran.add(k);
        return true;
      });
    }
    await clock.advanceTo(3_600_000);
    expect(ran.size).toBe(9);
  });

  test('promotes the oldest waiting key on success', async () => {
    const q = createKeyedRetryQueue<number>({ ...BACKOFF, maxActive: 1 });
    const order: number[] = [];
    for (const k of [1, 2, 3]) {
      q.schedule(k, async () => {
        order.push(k);
        return false;
      });
    }
    await clock.advanceTo(1_000);
    expect(order).toEqual([1, 2, 3]);
    expect(q.size()).toBe(0);
  });

  test('coalesces a waiting or resting key', async () => {
    const q = createKeyedRetryQueue<number>({ ...BACKOFF, maxActive: 1, maxRetries: 1 });
    const second = mock(async () => false);
    q.schedule(1, failing);
    await clock.advanceTo(50); // key 1 is now resting
    q.schedule(2, failing);
    q.schedule(3, failing); // waiting behind key 2
    q.schedule(1, second);
    q.schedule(3, second);
    expect(q.size()).toBe(3);
    await clock.advanceTo(400_000);
    expect(second).not.toHaveBeenCalled();
  });

  /** A job that hangs until released, recording how many run at once. */
  const gated = () => {
    const releases: Array<(again: boolean) => void> = [];
    const seen = { calls: 0, running: 0, peak: 0 };
    const job = async () => {
      seen.calls++;
      seen.peak = Math.max(seen.peak, ++seen.running);
      const again = await new Promise<boolean>((resolve) => releases.push(resolve));
      seen.running--;
      return again;
    };
    return {
      job,
      seen,
      releaseAll: (again: boolean) => releases.splice(0).forEach((r) => r(again)),
    };
  };

  test('a late result does not touch a newer entry', async () => {
    const q = createKeyedRetryQueue<number>({ ...BACKOFF, maxActive: 1 });
    const { job, seen, releaseAll } = gated();
    q.schedule(1, job);
    await clock.advanceTo(50); // first run in flight
    const flushed = q.flush(1); // joins it: no second run of the key
    await settle();
    expect(seen.calls).toBe(1);
    releaseAll(false);
    await flushed;
    const newer = mock(async () => true);
    q.schedule(1, newer);
    q.schedule(2, failing);
    expect(q.size()).toBe(2);
    expect(clock.armed()).toBe(1);
  });

  test('flush shares the maxActive slots with runs already in flight', async () => {
    const q = createKeyedRetryQueue<number>({ ...BACKOFF, maxActive: 2 });
    const { job, seen, releaseAll } = gated();
    for (let k = 0; k < 6; k++) q.schedule(k, job);
    await clock.advanceTo(50); // two timer runs in flight, four waiting
    const flushed = q.flush(1);
    for (let i = 0; i < 6; i++) {
      await settle();
      releaseAll(false);
    }
    await flushed;
    expect(seen.peak).toBe(2);
    expect(seen.calls).toBe(6);
    expect(q.size()).toBe(0);
  });

  test('a retry due while flush holds the slots is postponed, not lost', async () => {
    const q = createKeyedRetryQueue<number>({ ...BACKOFF, maxActive: 1, maxRetries: 1 });
    const { job, seen, releaseAll } = gated();
    q.schedule(1, job);
    await clock.advanceTo(50);
    releaseAll(true); // key 1 rests
    await settle();
    const other = mock(async () => false);
    q.schedule(2, other); // holds the only slot, due at 100
    // Stops after key 1, so only the postponed timer can run key 2.
    const flushed = q.flush(1, () => seen.calls >= 2);
    await clock.advanceTo(1_000); // flush is running key 1 meanwhile
    expect(other).not.toHaveBeenCalled();
    releaseAll(true);
    await flushed;
    await clock.advanceTo(2_000);
    expect(other).toHaveBeenCalledTimes(1);
  });

  test('flush stopped while waiting for a slot starts nothing more', async () => {
    const q = createKeyedRetryQueue<number>({ ...BACKOFF, maxActive: 1, maxRetries: 1 });
    const first = mock(async () => true);
    q.schedule(1, first);
    await clock.advanceTo(50); // key 1 rests, so it comes first in flush order
    const { job, seen, releaseAll } = gated();
    q.schedule(2, job);
    await clock.advanceTo(100); // key 2 holds the only slot
    const last = mock(async () => true);
    q.schedule(3, last);
    let stop = false;
    const flushed = q.flush(1, () => stop);
    await settle();
    stop = true;
    releaseAll(false);
    await flushed;
    expect(seen.calls).toBe(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(last).not.toHaveBeenCalled();
  });

  test('flush drains waiting and resting keys in batches', async () => {
    const q = createKeyedRetryQueue<number>({ ...BACKOFF, maxActive: 2, maxRetries: 1 });
    let broken = true;
    let running = 0;
    let peak = 0;
    for (let k = 0; k < 7; k++) {
      q.schedule(k, async () => {
        peak = Math.max(peak, ++running);
        await Promise.resolve();
        running--;
        return broken;
      });
    }
    await clock.advanceTo(50); // two rest, two are active, three wait
    broken = false;
    peak = 0;
    await q.flush();
    expect(q.size()).toBe(0);
    expect(peak).toBeLessThanOrEqual(2);
    expect(clock.armed()).toBe(0);
  });

  test('a failing flush leaves a resting key resting', async () => {
    const q = createKeyedRetryQueue<number>({ ...BACKOFF, maxRetries: 1 });
    const job = mock(async () => true);
    q.schedule(1, job);
    await clock.advanceTo(50);
    await q.flush(3);
    expect(job).toHaveBeenCalledTimes(4);
    await clock.advanceTo(300_000);
    expect(job).toHaveBeenCalledTimes(4);
  });

  test('flush starts no further batch once stopped', async () => {
    const q = createKeyedRetryQueue<number>({ ...BACKOFF, maxActive: 2 });
    let stop = false;
    const job = mock(async () => {
      stop = true;
      return true;
    });
    for (let k = 0; k < 5; k++) q.schedule(k, job);
    await q.flush(5, () => stop);
    expect(job).toHaveBeenCalledTimes(2);
    expect(q.size()).toBe(5);
  });
});
