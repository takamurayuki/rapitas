/**
 * theme-auto-run.scheduler-wiring.test
 *
 * POST /themes/:id/auto-run through the REAL ThemeAutoRunScheduler and TickDriver
 * (only its tick body is replaced): start → immediate stop, a wake while the tick
 * is in flight, and a start racing an in-flight tick never run two ticks at once.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import {
  ThemeAutoRunScheduler,
  internal,
  resetAllMocks,
  resetSchedulerSingleton,
} from '../../services/workflow/auto-run/theme-auto-run-scheduler.test-support';
import {
  notifyAutoRunWake,
  resetAutoRunWake,
} from '../../services/workflow/auto-run/wake/auto-run-wake';

const db = {
  theme: { findUnique: async () => ({ id: 1, isDevelopment: true, workingDirectory: '/test' }) },
};
mock.module('../../config', () => ({ prisma: db }));
mock.module('../../services/agents/settle-stopped-tasks', () => ({
  settleStoppedTasks: async () => [],
}));
const { themeAutoRunRoutes } = await import('./theme-auto-run');

let ticks = 0;
let active = 0;
let maxActive = 0;
let gate: Promise<void> | null = null;
let release: () => void = () => {};

function blockTicks(): void {
  gate = new Promise<void>((r) => (release = r));
}

function post(action: 'start' | 'stop' | 'pause') {
  return themeAutoRunRoutes.handle(
    new Request('http://localhost/themes/1/auto-run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    }),
  );
}

beforeEach(() => {
  resetAllMocks();
  resetAutoRunWake();
  resetSchedulerSingleton();
  ticks = active = maxActive = 0;
  gate = null;
  (internal(ThemeAutoRunScheduler.getInstance()) as unknown as { tick: () => Promise<void> }).tick =
    async () => {
      ticks++;
      active++;
      maxActive = Math.max(maxActive, active);
      if (gate) await gate;
      active--;
    };
});

afterEach(() => {
  release();
  ThemeAutoRunScheduler.getInstance().stop();
});

test('start ticks once at once; an immediate stop request keeps one running scheduler', async () => {
  expect((await post('start')).status).toBe(200);
  expect(ticks).toBe(1);
  expect((await post('stop')).status).toBe(200);
  await new Promise((r) => setTimeout(r, 5));
  // The stop action keeps polling alive (finalization and retries) and ticks no more than twice in total.
  expect(maxActive).toBe(1);
  expect(ticks).toBeLessThanOrEqual(2);
});

test('a wake while the route-started scheduler is stopped reaches nobody', async () => {
  await post('start');
  const scheduler = ThemeAutoRunScheduler.getInstance();
  scheduler.stop();
  const before = ticks;
  notifyAutoRunWake('queue_changed');
  await new Promise((r) => setTimeout(r, 5));
  expect(ticks).toBe(before);
});

test('a start request racing an in-flight tick never runs two ticks at once', async () => {
  blockTicks();
  await post('start'); // tick 1 now blocked
  await post('start'); // repeated start wakes the driver while tick 1 is running
  await post('stop');
  notifyAutoRunWake('execution_finished');
  await new Promise((r) => setTimeout(r, 5));
  expect(maxActive).toBe(1);
  release();
  await new Promise((r) => setTimeout(r, 20));
  expect(maxActive).toBe(1);
});
