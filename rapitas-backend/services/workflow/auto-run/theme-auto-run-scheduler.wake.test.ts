/**
 * theme-auto-run-scheduler.wake.test
 *
 * The scheduler ticks on events and on a 60 s fallback instead of a 12 s interval:
 * start() ticks at once, an event reaches the driver, a plan approval wakes it before any
 * status check, and stop() releases the subscription.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import {
  ThemeAutoRunScheduler,
  internal,
  resetSchedulerSingleton,
  resetAllMocks,
  mockResolveTaskThemeId,
} from './theme-auto-run-scheduler.test-support';
import { notifyAutoRunWake, resetAutoRunWake } from './wake/auto-run-wake';
import { FALLBACK_TICK_MS } from './wake/tick-driver';

type WithDriver = { driver: { wake: () => void } | null; unsubscribeWake: (() => void) | null };
const parts = (s: ThemeAutoRunScheduler) => s as unknown as WithDriver;

beforeEach(() => {
  resetAllMocks();
  resetAutoRunWake();
  resetSchedulerSingleton();
});

describe('scheduler wake wiring', () => {
  it('fallback period is 60 s', () => {
    expect(FALLBACK_TICK_MS).toBe(60_000);
  });

  it('start() ticks immediately and an event is forwarded to the driver', () => {
    const scheduler = ThemeAutoRunScheduler.getInstance();
    let ticks = 0;
    (internal(scheduler) as unknown as { tick: () => Promise<void> }).tick = async () => {
      ticks++;
    };
    scheduler.start(false);
    expect(ticks).toBe(1);
    let wakes = 0;
    const driver = parts(scheduler).driver!;
    const original = driver.wake.bind(driver);
    driver.wake = () => {
      wakes++;
      original();
    };
    notifyAutoRunWake('execution_finished');
    expect(wakes).toBe(1);
    scheduler.stop();
  });

  it('a repeated start() wakes the driver instead of waiting for the next poll', () => {
    const scheduler = ThemeAutoRunScheduler.getInstance();
    scheduler.start(false);
    let wakes = 0;
    const driver = parts(scheduler).driver!;
    driver.wake = () => void wakes++;
    scheduler.start(false);
    expect(wakes).toBe(1);
    scheduler.stop();
  });

  it('onPlanApproved wakes the driver even when the task has no theme', async () => {
    const scheduler = ThemeAutoRunScheduler.getInstance();
    scheduler.start(false);
    let wakes = 0;
    parts(scheduler).driver!.wake = () => void wakes++;
    mockResolveTaskThemeId.mockResolvedValueOnce(null as never);
    await scheduler.onPlanApproved(5);
    expect(wakes).toBe(1);
    scheduler.stop();
  });

  it('stop() drops the subscription: later events reach nobody', () => {
    const scheduler = ThemeAutoRunScheduler.getInstance();
    scheduler.start(false);
    const driver = parts(scheduler).driver!;
    let wakes = 0;
    driver.wake = () => void wakes++;
    scheduler.stop();
    notifyAutoRunWake('queue_changed');
    expect(wakes).toBe(0);
    expect(parts(scheduler).driver).toBeNull();
    expect(parts(scheduler).unsubscribeWake).toBeNull();
  });
});
