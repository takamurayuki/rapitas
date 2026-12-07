/**
 * workflow-stage-timing.test
 *
 * Limit behaviour of observeWorkflowStage (task 1824). The release of the runner, ledger and lock
 * claims is covered by workflow-stage-limit.integration.test.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { observeWorkflowStage } from './workflow-stage-timing';
import { WorkflowStageTimeoutError, shortStageLimitMs } from './workflow-stage-limit';

const never = () => new Promise<never>(() => {});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('observeWorkflowStage limit', () => {
  test('a stage finishing within the limit returns its value', async () => {
    expect(await observeWorkflowStage(1, 'context', async () => 'ok', 200)).toBe('ok');
  });

  test('without a limit a slow stage is never rejected', async () => {
    expect(await observeWorkflowStage(1, 's', async () => (await sleep(40), 7))).toBe(7);
  });

  test('inner rejection within the limit propagates as is', async () => {
    await expect(
      observeWorkflowStage(1, 's', async () => Promise.reject(new Error('boom')), 100),
    ).rejects.toThrow('boom');
  });

  test('a late rejection after the limit is swallowed (no unhandled rejection)', async () => {
    const onUnhandled = mock(() => {});
    process.on('unhandledRejection', onUnhandled);
    const late = () => sleep(40).then(() => Promise.reject(new Error('late')));
    await observeWorkflowStage(1, 's', late, 10).catch(() => {});
    await sleep(80);
    process.off('unhandledRejection', onUnhandled);
    expect(onUnhandled).not.toHaveBeenCalled();
  });

  test('limit env override: valid value used, junk and zero fall back to default', () => {
    const prev = process.env.RAPITAS_WORKFLOW_STAGE_LIMIT_MS;
    process.env.RAPITAS_WORKFLOW_STAGE_LIMIT_MS = '5000';
    expect(shortStageLimitMs()).toBe(5000);
    process.env.RAPITAS_WORKFLOW_STAGE_LIMIT_MS = '0';
    expect(shortStageLimitMs()).toBe(120_000);
    process.env.RAPITAS_WORKFLOW_STAGE_LIMIT_MS = 'abc';
    expect(shortStageLimitMs()).toBe(120_000);
    if (prev === undefined) delete process.env.RAPITAS_WORKFLOW_STAGE_LIMIT_MS;
    else process.env.RAPITAS_WORKFLOW_STAGE_LIMIT_MS = prev;
  });
});

/**
 * Timers and Date.now driven by the test. Timers due at the same instant fire in the order they
 * were armed, as the runtime does.
 * NOTE: elapsed time is asserted only on this clock. The runtime's timer and Date.now are separate
 * clocks (coarse on Windows): a real 30ms limit has fired 19ms later by Date.now.
 */
function manualClock() {
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout, now: Date.now };
  const timers = new Map<number, { at: number; fn: () => void }>();
  let now = 0;
  let nextId = 0;
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    timers.set(++nextId, { at: now + ms, fn });
    return nextId;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) =>
    void timers.delete(id)) as unknown as typeof clearTimeout;
  Date.now = () => now;
  return {
    armed: () => timers.size,
    /** Let time pass without running timers, as a blocked event loop does. */
    stall(ms: number): void {
      now += ms;
    },
    advance(ms: number): void {
      const end = now + ms;
      for (;;) {
        const due = [...timers]
          .filter(([, t]) => t.at <= end)
          .sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
      }
      now = end;
    },
    restore(): void {
      globalThis.setTimeout = real.set;
      globalThis.clearTimeout = real.clear;
      Date.now = real.now;
    },
  };
}

describe('completion racing the limit', () => {
  const LIMIT = 1000;
  let clock: ReturnType<typeof manualClock>;
  beforeEach(() => {
    clock = manualClock();
  });
  afterEach(() => clock.restore());

  const after = (ms: number) => () => new Promise<string>((r) => setTimeout(() => r('done'), ms));
  const observe = (operation: () => Promise<string>) =>
    observeWorkflowStage(1, 'context', operation, LIMIT).catch((e: unknown) => e);

  test('stuck stage rejects with stage name and waited time', async () => {
    const result = observe(never);
    clock.advance(LIMIT);
    const error = (await result) as WorkflowStageTimeoutError;
    expect(error).toBeInstanceOf(WorkflowStageTimeoutError);
    expect(error.stage).toBe('context');
    expect(error.elapsedMs).toBe(LIMIT);
    expect(error.message).toContain('"context"');
    expect(error.message).toContain(`${LIMIT}ms`);
    expect(/wall-clock/i.test(error.message)).toBe(false);
  });

  test('a limit timer firing late records the time actually waited, not the limit', async () => {
    const result = observe(never);
    clock.stall(LIMIT + 500);
    clock.advance(0);
    const error = (await result) as WorkflowStageTimeoutError;
    expect(error.elapsedMs).toBe(LIMIT + 500);
    expect(error.limitMs).toBe(LIMIT);
  });

  test('1ms before the limit: the result wins and every timer is disarmed', async () => {
    const result = observe(after(LIMIT - 1));
    clock.advance(LIMIT - 1);
    expect(await result).toBe('done');
    expect(clock.armed()).toBe(0);
  });

  test('same instant, completion armed first: the result wins and the limit is disarmed', async () => {
    const result = observe(after(LIMIT));
    clock.advance(LIMIT);
    expect(await result).toBe('done');
    expect(clock.armed()).toBe(0);
  });

  test('same instant, limit armed first: the limit wins and the late result is discarded', async () => {
    let finish: (v: string) => void = () => {};
    const result = observe(() => new Promise<string>((r) => (finish = r)));
    setTimeout(() => finish('done'), LIMIT); // armed after the limit, due at the same instant
    clock.advance(LIMIT);
    const error = await result;
    expect(error).toBeInstanceOf(WorkflowStageTimeoutError);
    expect((error as WorkflowStageTimeoutError).elapsedMs).toBe(LIMIT);
    expect(clock.armed()).toBe(0);
  });

  test('1ms after the limit: the limit wins', async () => {
    const result = observe(after(LIMIT + 1));
    clock.advance(LIMIT);
    expect(await result).toBeInstanceOf(WorkflowStageTimeoutError);
    clock.advance(1);
    expect(clock.armed()).toBe(0);
  });

  test("a finished stage's limit cannot cut the run that follows it", async () => {
    const first = observe(after(LIMIT - 1));
    clock.advance(LIMIT - 1);
    await first;
    let settled = false;
    const next = observeWorkflowStage(1, 'agent', after(LIMIT * 3)).finally(() => (settled = true));
    clock.advance(LIMIT * 2); // well past the first stage's deadline
    await Promise.resolve();
    expect(settled).toBe(false);
    clock.advance(LIMIT);
    expect(await next).toBe('done');
  });
});
