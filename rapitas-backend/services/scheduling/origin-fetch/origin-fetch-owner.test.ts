/**
 * origin-fetch-owner.test
 *
 * Verifies the single owner of periodic origin fetches: reuse within the age window,
 * one fetch for concurrent callers, failures never remembered, forced and invalidated fetches.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  ensureOriginFetched,
  invalidateOriginFetch,
  resetOriginFetchOwner,
  ORIGIN_FETCH_MAX_AGE_MS,
} from './origin-fetch-owner';

const DIR = '/nonexistent-origin-fetch-test-dir';

function counter(code = 0, delayMs = 0) {
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    return { code };
  };
  return { calls, run };
}

beforeEach(() => resetOriginFetchOwner());

describe('ensureOriginFetched', () => {
  test('second call inside the window does not fetch again', async () => {
    const c = counter();
    let t = 1_000;
    expect(await ensureOriginFetched(DIR, c.run, { now: () => t })).toBe(true);
    t += ORIGIN_FETCH_MAX_AGE_MS - 1;
    expect(await ensureOriginFetched(DIR, c.run, { now: () => t })).toBe(true);
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]).toEqual(['fetch', '--prune', '--quiet', 'origin']);
  });

  test('fetches again once the window has elapsed (boundary: exactly max age)', async () => {
    const c = counter();
    let t = 1_000;
    await ensureOriginFetched(DIR, c.run, { now: () => t });
    t += ORIGIN_FETCH_MAX_AGE_MS;
    await ensureOriginFetched(DIR, c.run, { now: () => t });
    expect(c.calls).toHaveLength(2);
  });

  test('concurrent callers share one fetch', async () => {
    const c = counter(0, 20);
    const r = await Promise.all([
      ensureOriginFetched(DIR, c.run),
      ensureOriginFetched(DIR, c.run),
      ensureOriginFetched(DIR, c.run),
    ]);
    expect(r).toEqual([true, true, true]);
    expect(c.calls).toHaveLength(1);
  });

  test('a failed fetch is reported and not remembered', async () => {
    const bad = counter(1);
    expect(await ensureOriginFetched(DIR, bad.run)).toBe(false);
    const good = counter();
    expect(await ensureOriginFetched(DIR, good.run)).toBe(true);
    expect(good.calls).toHaveLength(1);
  });

  test('a throwing runner is reported as failure', async () => {
    const run = async () => {
      throw new Error('boom');
    };
    expect(await ensureOriginFetched(DIR, run)).toBe(false);
  });

  test('maxAgeMs=0 forces a fetch', async () => {
    const c = counter();
    await ensureOriginFetched(DIR, c.run);
    await ensureOriginFetched(DIR, c.run, { maxAgeMs: 0 });
    expect(c.calls).toHaveLength(2);
  });

  test('invalidate makes the next call fetch', async () => {
    const c = counter();
    await ensureOriginFetched(DIR, c.run);
    invalidateOriginFetch();
    await ensureOriginFetched(DIR, c.run);
    expect(c.calls).toHaveLength(2);
  });

  test('a fetch that finishes after invalidate is not remembered', async () => {
    const slow = counter(0, 30);
    const p = ensureOriginFetched(DIR, slow.run);
    invalidateOriginFetch();
    await p;
    const next = counter();
    await ensureOriginFetched(DIR, next.run);
    expect(next.calls).toHaveLength(1);
  });

  test('a caller arriving after an invalidation never joins the fetch that started before it', async () => {
    const slow = counter(0, 30);
    const first = ensureOriginFetched(DIR, slow.run);
    invalidateOriginFetch(); // our own merge landed while that fetch was running
    const fresh = counter();
    expect(await ensureOriginFetched(DIR, fresh.run)).toBe(true);
    expect(fresh.calls).toHaveLength(1);
    await first;
    // the older fetch finishing must not reopen the window either
    const after = counter();
    await ensureOriginFetched(DIR, after.run);
    expect(after.calls).toHaveLength(0);
  });

  test('a clock that moved backwards does not reuse the result', async () => {
    const c = counter();
    await ensureOriginFetched(DIR, c.run, { now: () => 10_000 });
    await ensureOriginFetched(DIR, c.run, { now: () => 5_000 });
    expect(c.calls).toHaveLength(2);
  });
});
