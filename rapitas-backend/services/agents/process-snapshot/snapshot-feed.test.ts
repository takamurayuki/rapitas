/**
 * snapshot-feed.test
 *
 * Task 1578 (2026-11-30): every agent CLI used to read the machine-wide process
 * table on its own 30s timer, with a synchronous PowerShell call. These tests
 * pin the shared feed: one asynchronous read per 30s however many trackers and
 * samplers listen, no overlapping reads, and no stale results.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  SNAPSHOT_FEED_INTERVAL_MS,
  configureSnapshotFeed,
  flushSnapshotFeed,
  resetSnapshotFeed,
  subscribeProcessSnapshots,
  type ResourceSnapshotEntry,
} from './index';

const ROW: ResourceSnapshotEntry = { pid: 1, ppid: 0, cmd: 'x', birth: '10', exe: 'a.exe' };

/** A manual clock: `tick()` fires the scheduled function once. */
function manualSchedule() {
  const state = {
    fn: null as null | (() => void),
    intervalMs: 0,
    cancelled: 0,
    tick: () => state.fn?.(),
  };
  const schedule = (fn: () => void, intervalMs: number) => {
    state.fn = fn;
    state.intervalMs = intervalMs;
    return () => {
      state.cancelled += 1;
      state.fn = null;
    };
  };
  return { state, schedule };
}

afterEach(() => resetSnapshotFeed());

describe('subscribeProcessSnapshots', () => {
  test('N=4 agents (a tracker and a sampler each) share one read per 30s period', async () => {
    let reads = 0;
    const { state, schedule } = manualSchedule();
    configureSnapshotFeed({ read: async () => (reads++, [ROW]), schedule });
    const received = Array.from({ length: 8 }, () => 0);
    received.forEach((_, i) => subscribeProcessSnapshots(() => (received[i] += 1)));
    await flushSnapshotFeed();
    for (let i = 0; i < 10; i++) {
      state.tick();
      await flushSnapshotFeed();
    }
    expect(reads).toBe(11); // the first subscription's immediate read + 10 periods
    expect(state.intervalMs).toBe(30_000);
    expect(SNAPSHOT_FEED_INTERVAL_MS).toBe(30_000);
    expect(received).toEqual(Array.from({ length: 8 }, () => 11));
  });

  test('subscribing returns at once while the read is still pending, and reads never overlap', async () => {
    let reads = 0;
    const { state, schedule } = manualSchedule();
    configureSnapshotFeed({ read: () => (reads++, new Promise<never>(() => {})), schedule });
    let timerFired = false;
    const timer = new Promise<void>((resolve) =>
      setTimeout(() => {
        timerFired = true;
        resolve();
      }, 0),
    );
    subscribeProcessSnapshots(() => {});
    state.tick();
    state.tick();
    state.tick();
    await timer; // the event loop kept running
    expect(timerFired).toBe(true);
    expect(reads).toBe(1);
  });

  test('a failed read delivers nothing and the next period reads again', async () => {
    let reads = 0;
    const { state, schedule } = manualSchedule();
    configureSnapshotFeed({
      read: async () => {
        reads += 1;
        if (reads === 1) throw new Error('powershell timed out');
        return [ROW];
      },
      schedule,
    });
    const got: ResourceSnapshotEntry[][] = [];
    subscribeProcessSnapshots((snap) => got.push(snap));
    await flushSnapshotFeed();
    expect(got).toEqual([]);
    state.tick();
    await flushSnapshotFeed();
    expect(reads).toBe(2);
    expect(got).toEqual([[ROW]]);
  });

  test('the last unsubscribe cancels the period, and no read starts without listeners', async () => {
    let reads = 0;
    const { state, schedule } = manualSchedule();
    configureSnapshotFeed({ read: async () => (reads++, [ROW]), schedule });
    const a = subscribeProcessSnapshots(() => {});
    const b = subscribeProcessSnapshots(() => {});
    await flushSnapshotFeed();
    a();
    expect(state.cancelled).toBe(0);
    b();
    b(); // idempotent
    expect(state.cancelled).toBe(1);
    expect(reads).toBe(1);
  });

  test('a read left over from before a resubscribe is dropped and does not block the new first read', async () => {
    const pending: Array<(rows: ResourceSnapshotEntry[]) => void> = [];
    const { schedule } = manualSchedule();
    configureSnapshotFeed({
      read: () => new Promise((resolve) => pending.push(resolve)),
      schedule,
    });
    const got: string[] = [];
    const off = subscribeProcessSnapshots(() => got.push('old'));
    await Promise.resolve();
    await Promise.resolve();
    expect(pending.length).toBe(1);
    off();
    subscribeProcessSnapshots((snap) => got.push(`new:${snap[0]?.cmd}`));
    await Promise.resolve();
    await Promise.resolve();
    expect(pending.length).toBe(2);
    pending[0]([{ ...ROW, cmd: 'stale' }]);
    pending[1]([{ ...ROW, cmd: 'fresh' }]);
    await flushSnapshotFeed();
    expect(got).toEqual(['new:fresh']);
  });

  test('a listener that subscribes while a read is in flight waits for the next read (D2)', async () => {
    let release!: (rows: ResourceSnapshotEntry[]) => void;
    let reads = 0;
    const { state, schedule } = manualSchedule();
    configureSnapshotFeed({
      read: () => (reads++, new Promise((resolve) => (release = resolve))),
      schedule,
    });
    const early: string[] = [];
    const late: string[] = [];
    subscribeProcessSnapshots((s) => early.push(s[0].cmd));
    subscribeProcessSnapshots((s) => early.push(`same-tick:${s[0].cmd}`));
    await Promise.resolve();
    await Promise.resolve();
    subscribeProcessSnapshots((s) => late.push(s[0].cmd));
    release([{ ...ROW, cmd: 'first' }]);
    await flushSnapshotFeed();
    expect(early).toEqual(['first', 'same-tick:first']);
    expect(late).toEqual([]);
    state.tick();
    await Promise.resolve();
    await Promise.resolve();
    release([{ ...ROW, cmd: 'second' }]);
    await flushSnapshotFeed();
    expect(late).toEqual(['second']);
    expect(reads).toBe(2);
  });

  test('a listener unsubscribed by another listener during delivery is not called', async () => {
    const { schedule } = manualSchedule();
    configureSnapshotFeed({ read: async () => [ROW], schedule });
    const calls: string[] = [];
    let offB = () => {};
    subscribeProcessSnapshots(() => {
      calls.push('a');
      offB();
    });
    offB = subscribeProcessSnapshots(() => calls.push('b'));
    await flushSnapshotFeed();
    expect(calls).toEqual(['a']);
  });

  test('one throwing listener does not stop delivery to the others', async () => {
    const { schedule } = manualSchedule();
    configureSnapshotFeed({ read: async () => [ROW], schedule });
    let delivered = 0;
    subscribeProcessSnapshots(() => {
      throw new Error('boom');
    });
    subscribeProcessSnapshots(() => (delivered += 1));
    await flushSnapshotFeed();
    expect(delivered).toBe(1);
  });
});
