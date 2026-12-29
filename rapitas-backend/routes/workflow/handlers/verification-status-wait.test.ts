/**
 * verification-status-wait.test
 *
 * Unit tests for how `waitSeconds` is read and how the wait loop ends, with an
 * injected clock so nothing waits in real time.
 */
import { describe, expect, test } from 'bun:test';
import type { VerificationJobRecord } from '../../../services/workflow/verification-job-store';
import { MAX_WAIT_SECONDS, parseWaitSeconds, waitForJobEnd } from './verification-status-wait';

describe('parseWaitSeconds', () => {
  test('returns 0 when waitSeconds is absent', () => {
    expect(parseWaitSeconds(undefined)).toBe(0);
  });

  test('keeps 100 as is', () => {
    expect(parseWaitSeconds('100')).toBe(100);
    expect(MAX_WAIT_SECONDS).toBe(100);
  });

  test('clamps values above 100', () => {
    expect(parseWaitSeconds('101')).toBe(100);
    expect(parseWaitSeconds('99999')).toBe(100);
  });

  test('treats zero and negative as no wait', () => {
    expect(parseWaitSeconds('0')).toBe(0);
    expect(parseWaitSeconds('-5')).toBe(0);
  });

  test('treats non-numeric as no wait', () => {
    for (const raw of ['abc', '', 'NaN', 'Infinity', '1e2', '0x10', ' 5', '5s', null, {}]) {
      expect(parseWaitSeconds(raw)).toBe(0);
    }
  });

  test('truncates fractions and uses the first of repeated values', () => {
    expect(parseWaitSeconds('2.5')).toBe(2);
    expect(parseWaitSeconds(['7', '30'])).toBe(7);
    expect(parseWaitSeconds([])).toBe(0);
  });
});

function fakeClock() {
  let t = 0;
  const slept: number[] = [];
  return {
    slept,
    now: () => t,
    sleep: async (ms: number) => {
      slept.push(ms);
      t += ms;
    },
  };
}

const running: VerificationJobRecord = {
  runId: 'r1',
  taskId: 1,
  status: 'running',
  startedAt: '2026-12-21T00:00:00.000Z',
};

describe('waitForJobEnd', () => {
  test('does not sleep when the job already ended', async () => {
    const clock = fakeClock();
    const done = { ...running, status: 'completed' as const };
    const res = await waitForJobEnd(done, 30, async () => running, clock);
    expect(res.status).toBe('completed');
    expect(clock.slept).toEqual([]);
  });

  test('does not sleep when no wait was requested', async () => {
    const clock = fakeClock();
    const res = await waitForJobEnd(running, 0, async () => running, clock);
    expect(res.status).toBe('running');
    expect(clock.slept).toEqual([]);
  });

  test('stops at the first poll that sees an end state, before the deadline', async () => {
    const clock = fakeClock();
    let polls = 0;
    const res = await waitForJobEnd(
      running,
      30,
      async () => (++polls >= 3 ? { ...running, status: 'completed' as const } : running),
      clock,
    );
    expect(res.status).toBe('completed');
    expect(clock.now()).toBe(3000);
    expect(clock.now()).toBeLessThan(30_000);
  });

  test.each(['failed', 'interrupted'] as const)('returns %s as soon as it appears', async (s) => {
    const clock = fakeClock();
    const res = await waitForJobEnd(running, 30, async () => ({ ...running, status: s }), clock);
    expect(res.status).toBe(s);
    expect(clock.slept).toEqual([1000]);
  });

  test('returns running after exactly the deadline', async () => {
    const clock = fakeClock();
    const res = await waitForJobEnd(running, 5, async () => running, clock);
    expect(res.status).toBe('running');
    expect(clock.now()).toBe(5000);
  });

  test('every sleep is at most one poll interval', async () => {
    const clock = fakeClock();
    await waitForJobEnd(running, 2, async () => running, clock);
    expect(clock.slept).toEqual([1000, 1000]);
  });

  test('a poll that finds the job gone returns the last known record', async () => {
    const clock = fakeClock();
    const res = await waitForJobEnd(running, 5, async () => null, clock);
    expect(res.runId).toBe('r1');
  });

  test('a failing poll rejects instead of waiting on', async () => {
    const clock = fakeClock();
    const fail = async () => {
      throw new Error('db down');
    };
    await expect(waitForJobEnd(running, 5, fail, clock)).rejects.toThrow('db down');
    expect(clock.slept).toEqual([1000]);
  });

  test('concurrent waits resolve independently', async () => {
    const a = fakeClock();
    const b = fakeClock();
    let pa = 0;
    const [ra, rb] = await Promise.all([
      waitForJobEnd(
        running,
        30,
        async () => (++pa >= 2 ? { ...running, status: 'completed' as const } : running),
        a,
      ),
      waitForJobEnd(running, 3, async () => running, b),
    ]);
    expect(ra.status).toBe('completed');
    expect(rb.status).toBe('running');
    expect(a.now()).toBe(2000);
    expect(b.now()).toBe(3000);
  });
});
