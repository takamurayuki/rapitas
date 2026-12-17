/**
 * event-loop-lag-watchdog stall-kind tests
 *
 * Verifies that a single >=15s stall is only treated as a restart-worthy hang
 * when the process was actually burning CPU (2026-10-08..12: five daily
 * self-restarts after stalls that had already recovered by the time the timer ran).
 */
import { describe, test, expect, mock, afterEach } from 'bun:test';

type LogCall = [Record<string, unknown>, string];

const warnCalls: LogCall[] = [];
const noopLogger = {
  info: () => {},
  error: () => {},
  warn: (fields: Record<string, unknown>, msg: string) => {
    warnCalls.push([fields, msg]);
  },
  debug: () => {},
  fatal: () => {},
};

mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

const { startEventLoopLagWatchdog, stopEventLoopLagWatchdog } =
  await import('./event-loop-lag-watchdog');

interface HealCall {
  reason: string;
  diagnosis: { stallKind: string; cpuRatio: number };
}

/**
 * Drives the real interval callback under a controlled clock. `cpuRatio` is the
 * fraction of each tick's wall time the stubbed process.cpuUsage() reports as
 * busy; `'throw'` makes cpuUsage() throw.
 */
function run(lagMsList: number[], cpuRatio: number | number[] | 'throw'): HealCall[] {
  const realNow = Date.now;
  const realInterval = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  const realCpuUsage = process.cpuUsage;
  let clockMs = 10_000;
  let cpuMicros = 0;
  let tick: (() => void) | undefined;
  let intervalMs = 0;
  const heals: HealCall[] = [];
  Date.now = () => clockMs;
  process.cpuUsage = (() => {
    if (cpuRatio === 'throw') throw new Error('cpuUsage unavailable');
    return { user: cpuMicros, system: 0 };
  }) as typeof process.cpuUsage;
  globalThis.setInterval = ((callback: () => void, ms: number) => {
    tick = callback;
    intervalMs = ms;
    return 1;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = (() => {}) as typeof clearInterval;
  try {
    startEventLoopLagWatchdog((reason, _sections, _recent, diagnosis) => {
      heals.push({ reason, diagnosis });
    });
    for (const [index, lagMs] of lagMsList.entries()) {
      const elapsed = intervalMs + lagMs;
      clockMs += elapsed;
      if (cpuRatio !== 'throw') {
        const ratio = Array.isArray(cpuRatio) ? cpuRatio[index] : cpuRatio;
        cpuMicros += elapsed * ratio * 1000;
      }
      tick!();
    }
  } finally {
    stopEventLoopLagWatchdog();
    Date.now = realNow;
    process.cpuUsage = realCpuUsage;
    globalThis.setInterval = realInterval;
    globalThis.clearInterval = realClear;
  }
  return heals;
}

describe('event-loop-lag-watchdog stall kind', () => {
  afterEach(() => {
    stopEventLoopLagWatchdog();
    warnCalls.length = 0;
  });

  test('単発15s超でもCPUをほぼ使っていない停止は再起動せずWARNに分類を残す', () => {
    const heals = run([17_000], 0.05);
    expect(heals).toHaveLength(0);
    const [fields] = warnCalls[0];
    expect(fields.stallKind).toBe('not-scheduled');
    expect(fields.selfHealSkipped).toBe('not-scheduled-single-stall');
  });

  test('CPUを使っていた単発15s超の停止は従来どおり再起動する', () => {
    const heals = run([17_000], 1);
    expect(heals).toHaveLength(1);
    expect(heals[0].reason).toContain('single stall');
    expect(heals[0].diagnosis.stallKind).toBe('cpu-bound');
    expect('selfHealSkipped' in warnCalls[0][0]).toBe(false);
  });

  test('cpuUsage()が例外を投げたら cpu-bound 扱いで再起動する', () => {
    const heals = run([17_000], 'throw');
    expect(heals).toHaveLength(1);
    expect(heals[0].diagnosis.stallKind).toBe('cpu-bound');
  });

  test('not-scheduled cumulative stalls do not trigger self-heal', () => {
    const heals = run([15_000, 14_999, 3_000], 0.05);
    expect(heals).toHaveLength(0);
    const skipped = warnCalls.filter(([f]) => f.selfHealSkipped === 'not-scheduled-cumulative');
    expect(skipped.length).toBeGreaterThan(0);
  });

  test('not-scheduled の停止を重ねても healingTriggered は立たず、後続の cpu-bound 累積は判定される', () => {
    const heals = run([16_000, 16_000, 10_000, 10_000, 10_000], [0.05, 0.05, 1, 1, 1]);
    expect(heals).toHaveLength(1);
    expect(heals[0].reason).toContain('cumulative stall of 30000ms');
  });

  test('mixed stalls count only cpu-bound toward the cumulative trigger', () => {
    // 20s idle + 12s busy = 32s total, but only 12s counts.
    expect(run([10_000, 10_000, 6_000, 6_000], [0.05, 0.05, 1, 1])).toHaveLength(0);
  });

  test('cpu-bound cumulative exactly at the threshold heals', () => {
    const heals = run([10_000, 10_000, 10_000], 1);
    expect(heals).toHaveLength(1);
    expect(heals[0].reason).toContain('cumulative stall of 30000ms');
  });

  test('cpu-bound cumulative just below the threshold does not heal', () => {
    expect(run([10_000, 10_000, 9_999], 1)).toHaveLength(0);
  });

  test('unmeasurable cpu is counted as cpu-bound', () => {
    expect(run([10_000, 10_000, 10_000], 'throw')).toHaveLength(1);
  });

  test('stalls outside the window are not summed', () => {
    // 260 quiet 500ms ticks (130s) push the first two stalls out of the 120s window.
    expect(run([14_000, 14_000, ...Array(260).fill(0), 14_000], 1)).toHaveLength(0);
  });

  test('メッセージ本文は不変で署名は ~#.#s のまま', () => {
    run([17_000], 0.05);
    const msg = warnCalls[0][1];
    expect(msg).toBe('Event loop stalled ~17.0s');
    expect(msg.replace(/\d+/g, '#')).toBe('Event loop stalled ~#.#s');
  });
});
