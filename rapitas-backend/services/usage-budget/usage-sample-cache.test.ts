/**
 * usage-sample-cache.test
 *
 * The month's execution samples are loaded at most once per window, however
 * often the budget is evaluated.
 */
import { describe, expect, it } from 'bun:test';
import { cacheSampleLoader, USAGE_SAMPLE_TTL_MS } from './usage-sample-cache';
import type { ClassificationRule } from './usage-budget-types';

const SINCE = new Date('2026-11-21T00:00:00Z');
const T0 = new Date('2026-12-20T05:00:00Z');
const rule = (keyword: string): ClassificationRule => ({
  themeId: 1,
  keyword,
  sortOrder: 0,
  enabled: true,
});

function setup() {
  const calls: Array<{ since: Date; now: Date }> = [];
  let release: (() => void) | null = null;
  const loader = async (since: Date, _rules: ClassificationRule[], now: Date) => {
    calls.push({ since, now });
    if (release === null) await Promise.resolve();
    return { samples: [], unresolvedCount: calls.length };
  };
  return { calls, cached: cacheSampleLoader(loader), hold: (fn: () => void) => (release = fn) };
}

const at = (ms: number) => new Date(T0.getTime() + ms);

describe('cacheSampleLoader', () => {
  it('loads once for calls inside the window', async () => {
    const { calls, cached } = setup();
    const first = await cached(SINCE, [], T0);
    const second = await cached(SINCE, [], at(60_000));
    const last = await cached(SINCE, [], at(USAGE_SAMPLE_TTL_MS - 1));
    expect(calls).toHaveLength(1);
    expect(second).toBe(first);
    expect(last).toBe(first);
  });

  it('loads again once the window has passed', async () => {
    const { calls, cached } = setup();
    await cached(SINCE, [], T0);
    await cached(SINCE, [], at(USAGE_SAMPLE_TTL_MS));
    expect(calls).toHaveLength(2);
    expect(calls[1].now).toEqual(at(USAGE_SAMPLE_TTL_MS));
  });

  it('shares one load between calls that arrive together', async () => {
    const { calls, cached } = setup();
    const [a, b] = await Promise.all([cached(SINCE, [], T0), cached(SINCE, [], at(5))]);
    expect(calls).toHaveLength(1);
    expect(b).toBe(a);
  });

  it('loads separately for another start or other rules', async () => {
    const { calls, cached } = setup();
    await cached(SINCE, [], T0);
    await cached(new Date('2026-12-01T00:00:00Z'), [], T0);
    await cached(SINCE, [rule('ui')], T0);
    await cached(SINCE, [rule('ui')], at(1000));
    expect(calls).toHaveLength(3);
  });

  it('does not keep a failed load', async () => {
    let fail = true;
    let n = 0;
    const cached = cacheSampleLoader(async () => {
      n += 1;
      if (fail) throw new Error('database timed out');
      return { samples: [], unresolvedCount: 0 };
    });
    await expect(cached(SINCE, [], T0)).rejects.toThrow('database timed out');
    fail = false;
    await cached(SINCE, [], at(1000));
    expect(n).toBe(2);
  });

  it('keeps only the latest window per key', async () => {
    const { calls, cached } = setup();
    for (let day = 0; day < 40; day++) {
      await cached(new Date(SINCE.getTime() + day * 86_400_000), [], T0);
    }
    expect(calls).toHaveLength(40);
    // The first start was evicted, so it loads again.
    await cached(SINCE, [], at(1000));
    expect(calls).toHaveLength(41);
  });
});
