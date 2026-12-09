/**
 * session-cost-sweep.test-helpers.test
 *
 * `until` polled every millisecond with no deadline, so a condition that never
 * held kept the sweep test files running at ~0.8 core with no output until an
 * outer timeout killed them (2026-12-07: 1841's run, and the supervisor's).
 * A wait that cannot finish must fail fast and say what it waited for.
 */
import { describe, expect, test } from 'bun:test';
import { until } from './session-cost-sweep.test-helpers';

describe('until', () => {
  test('resolves once the condition holds', async () => {
    let n = 0;
    await until(() => ++n >= 3);
    expect(n).toBe(3);
  });

  test('a condition that never holds rejects at the deadline, naming the wait', async () => {
    const started = Date.now();
    await expect(
      until(() => false, { timeoutMs: 50, label: 'reads.length === 6' }),
    ).rejects.toThrow(/reads\.length === 6/);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
