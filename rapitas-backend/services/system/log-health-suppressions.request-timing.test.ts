/**
 * log-health-suppressions.request-timing.test
 *
 * The event-loop stall line (task 1849) is a measurement, so the daily log check
 * must not file it. The slow request line stays filed.
 */
import { describe, test, expect } from 'bun:test';
import { classifyLogSignature } from './log-health-suppressions';
import { groupEntries } from './log-health-check';

const STALL = { level: 40, name: 'request-timing-loop-lag', msg: 'Event loop held' };

describe('task 1849: Event loop held', () => {
  test('is suppressed for the stall sampler with a stated reason', () => {
    const v = classifyLogSignature(STALL.name, STALL.msg);
    expect(v.suppressed).toBe(true);
    expect(v.because).toBeTruthy();
  });

  test('does not leak to other loggers or the slow request line', () => {
    expect(classifyLogSignature('some-other-logger', STALL.msg).suppressed).toBe(false);
    expect(classifyLogSignature(STALL.name, 'Event loop held by something else').suppressed).toBe(
      false,
    );
    expect(classifyLogSignature('request-timing', 'Slow request').suppressed).toBe(false);
  });

  test('groupEntries drops the stall line', () => {
    const groups = groupEntries([
      STALL,
      STALL,
      STALL,
      { level: 40, name: 'request-timing', msg: 'Slow request' },
    ]);
    expect(groups.map((group) => group.normalizedMsg)).toEqual(['Slow request']);
  });
});
