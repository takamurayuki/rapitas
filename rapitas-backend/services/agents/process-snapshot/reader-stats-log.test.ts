/**
 * reader-stats-log.test
 *
 * Task 1840: the backend logs, once per period, how many PowerShell processes
 * its process-table reads started and how many reads timed out. The schedule is
 * injected, so no test waits for a real period.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as reader from '../../../../scripts/process-kill/table/persistent-reader.cjs';
import { startReaderStatsLog, stopReaderStatsLog } from './reader-stats-log';

const ZERO = {
  spawns: 0,
  staleDropped: 0,
  legacyCalls: 0,
  timeouts: 0,
  timeoutKills: 0,
  oneShotTimeouts: 0,
  coalesced: 0,
  syncFull: 0,
  syncPid: 0,
};

function harness(enabled = true) {
  const timers: Array<{ fn: () => void; ms: number; unrefs: number }> = [];
  const logs: Array<{ fields: Record<string, number>; message: string }> = [];
  let counters = { ...ZERO };
  const deps = {
    enabled: () => enabled,
    read: () => ({ ...counters }),
    info: (fields: Record<string, number>, message: string) => logs.push({ fields, message }),
    schedule: (fn: () => void, ms: number) => {
      const timer = { fn, ms, unrefs: 0 };
      timers.push(timer);
      return {
        unref: () => {
          timer.unrefs += 1;
        },
      };
    },
  };
  const add = (more: Partial<typeof ZERO>) => {
    for (const [key, value] of Object.entries(more)) counters[key as keyof typeof ZERO] += value;
  };
  return { deps, timers, logs, add };
}

afterEach(() => stopReaderStatsLog());

describe('startReaderStatsLog', () => {
  test("logs each period's own counts, not the running totals", () => {
    const h = harness();
    h.add({ spawns: 9 }); // before the start: belongs to no period
    expect(startReaderStatsLog(h.deps)).toBe(true);
    expect(h.timers.map((t) => [t.ms, t.unrefs])).toEqual([[60_000, 1]]);
    expect(h.logs).toEqual([]);

    h.add({
      spawns: 2,
      legacyCalls: 3,
      timeouts: 4,
      timeoutKills: 1,
      oneShotTimeouts: 2,
      syncFull: 5,
      syncPid: 6,
    });
    h.timers[0]!.fn();
    h.add({ spawns: 1, coalesced: 7, staleDropped: 8 });
    h.timers[0]!.fn();

    expect(h.logs.map((l) => l.message)).toEqual([
      'Process reader launch counts',
      'Process reader launch counts',
    ]);
    expect(h.logs[0]!.fields).toEqual({
      ...ZERO,
      spawns: 2,
      legacyCalls: 3,
      timeouts: 4,
      timeoutKills: 1,
      oneShotTimeouts: 2,
      syncFull: 5,
      syncPid: 6,
      pid: process.pid,
    });
    expect(h.logs[1]!.fields).toEqual({
      ...ZERO,
      spawns: 1,
      coalesced: 7,
      staleDropped: 8,
      pid: process.pid,
    });
  });

  test('logs zeros for an idle period', () => {
    const h = harness();
    startReaderStatsLog(h.deps);
    h.timers[0]!.fn();
    expect(h.logs[0]!.fields).toEqual({ ...ZERO, pid: process.pid });
  });

  test('starting twice schedules one timer', () => {
    const h = harness();
    expect(startReaderStatsLog(h.deps)).toBe(true);
    expect(startReaderStatsLog(h.deps)).toBe(false);
    expect(h.timers.length).toBe(1);
  });

  test('does not start when the reader is disabled', () => {
    const h = harness(false);
    expect(startReaderStatsLog(h.deps)).toBe(false);
    expect(h.timers.length).toBe(0);
  });
});

describe('production wiring', () => {
  afterAll(() => reader.resetPersistentReader());

  test('importing the backend binding schedules the 60s log', async () => {
    reader.setPersistentReaderEnabled(true);
    const scheduled = spyOn(globalThis, 'setInterval');
    try {
      await import('../process-kill/child-process-binding');
      expect(scheduled.mock.calls.map((call) => call[1])).toContain(60_000);
    } finally {
      scheduled.mockRestore();
    }
  });
});
