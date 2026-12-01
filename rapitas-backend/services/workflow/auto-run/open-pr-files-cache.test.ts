/**
 * open-pr-files-cache.test.ts
 *
 * Unit tests for the TTL-cached PR changed-files fetcher (task 573,
 * requirement B). gh is stubbed. The theme-scoped open auto-PR query is tested
 * in open-pr-files-cache.theme-query.test.ts.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import {
  PR_FILES_CACHE_TTL_MS,
  clearPrFilesCache,
  getPrChangedFiles,
  type PrFilesDeps,
} from './open-pr-files-cache';

function ghDeps(stdout: string | Error, nowRef: { t: number }): PrFilesDeps & { calls: number[] } {
  const calls: number[] = [];
  return {
    calls,
    execGh: async (command) => {
      calls.push(1);
      if (stdout instanceof Error) throw stdout;
      // Sanity: the command must target `pr view <n> --json files`.
      expect(command).toContain('pr view');
      expect(command).toContain('--json files');
      return stdout;
    },
    now: () => nowRef.t,
  };
}

describe('getPrChangedFiles (TTL cache)', () => {
  beforeEach(() => clearPrFilesCache());

  const PAYLOAD = JSON.stringify({
    files: [{ path: 'services/a.ts' }, { path: 'routes/b.ts' }, { path: '' }],
  });

  it('parses .files[].path and drops empty paths', async () => {
    const nowRef = { t: 1000 };
    const deps = ghDeps(PAYLOAD, nowRef);
    const files = await getPrChangedFiles('/repo', 358, deps);
    expect(files).toEqual(['services/a.ts', 'routes/b.ts']);
  });

  it('serves a second call within the TTL from cache (no extra gh call)', async () => {
    const nowRef = { t: 1000 };
    const deps = ghDeps(PAYLOAD, nowRef);
    await getPrChangedFiles('/repo', 358, deps);
    nowRef.t += PR_FILES_CACHE_TTL_MS - 1;
    const files = await getPrChangedFiles('/repo', 358, deps);
    expect(files).toEqual(['services/a.ts', 'routes/b.ts']);
    expect(deps.calls.length).toBe(1);
  });

  it('re-fetches after the TTL expires', async () => {
    const nowRef = { t: 1000 };
    const deps = ghDeps(PAYLOAD, nowRef);
    await getPrChangedFiles('/repo', 358, deps);
    nowRef.t += PR_FILES_CACHE_TTL_MS;
    await getPrChangedFiles('/repo', 358, deps);
    expect(deps.calls.length).toBe(2);
  });

  it('caches per PR number independently', async () => {
    const nowRef = { t: 1000 };
    const deps = ghDeps(PAYLOAD, nowRef);
    await getPrChangedFiles('/repo', 358, deps);
    await getPrChangedFiles('/repo', 363, deps);
    expect(deps.calls.length).toBe(2);
  });

  it('gh error → empty list (fail-open), cached for the TTL', async () => {
    const nowRef = { t: 1000 };
    const deps = ghDeps(new Error('gh exploded'), nowRef);
    expect(await getPrChangedFiles('/repo', 999, deps)).toEqual([]);
    // Failure is memoized: no immediate hammering of gh.
    expect(await getPrChangedFiles('/repo', 999, deps)).toEqual([]);
    expect(deps.calls.length).toBe(1);
  });

  it('unparseable gh output → empty list (fail-open)', async () => {
    const nowRef = { t: 1000 };
    const deps = ghDeps('not json at all', nowRef);
    expect(await getPrChangedFiles('/repo', 111, deps)).toEqual([]);
  });

  it.each(['CLOSED', 'MERGED'])('ignores files for a remotely %s PR', async (state) => {
    const deps = ghDeps(JSON.stringify({ state, files: [{ path: 'still/listed.ts' }] }), { t: 1 });
    expect(await getPrChangedFiles('/repo', 619, deps)).toEqual([]);
  });

  it('does not share same-number PR snapshots across repositories', async () => {
    const nowRef = { t: 1000 };
    await getPrChangedFiles('/one', 1, ghDeps(JSON.stringify({ state: 'CLOSED' }), nowRef));
    expect(await getPrChangedFiles('/two', 1, ghDeps(PAYLOAD, nowRef))).toEqual([
      'services/a.ts',
      'routes/b.ts',
    ]);
  });

  // Stale-while-revalidate contract. This read sits on the auto-run scheduler's
  // 12-second advance path, so an expired entry is served from cache and the
  // refresh happens in the background: a merged PR is therefore reported as open
  // for ONE more read, and correct from the next one. The cost is one extra tick
  // of a conservative overlap hold (itself capped at 30 minutes); the benefit is
  // that the tick never waits on GitHub — measured 2026-10-06, blocking refreshes
  // produced 116 slow advances totalling 429.8 s, median 3.5 s.
  it('TTL 失効時は古い値を即返し、裏で更新してから次の読み取りで新しい state になる', async () => {
    const nowRef = { t: 1000 };
    expect(await getPrChangedFiles('/repo', 1, ghDeps(PAYLOAD, nowRef))).toHaveLength(2);

    nowRef.t += PR_FILES_CACHE_TTL_MS;
    const mergedDeps = ghDeps(
      JSON.stringify({ state: 'MERGED', files: [{ path: 'services/a.ts' }] }),
      nowRef,
    );

    // 1回目: 古い値(open 扱い)が即座に返る。
    expect(await getPrChangedFiles('/repo', 1, mergedDeps)).toHaveLength(2);
    // 背景更新はこの時点で発行済み。
    expect(mergedDeps.calls.length).toBe(1);

    // 背景更新の完了を待つ。
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 2回目: MERGED が反映され、重複判定の対象から外れる。
    expect(await getPrChangedFiles('/repo', 1, mergedDeps)).toEqual([]);
  });

  // The point of the change: a stale read must not block on gh.
  it('古い値の読み取りは gh の完了を待たない', async () => {
    const nowRef = { t: 1000 };
    await getPrChangedFiles('/repo', 2, ghDeps(PAYLOAD, nowRef));
    nowRef.t += PR_FILES_CACHE_TTL_MS;

    let released: (() => void) | undefined;
    const calls: number[] = [];
    const blockingDeps: PrFilesDeps = {
      execGh: async () => {
        calls.push(1);
        await new Promise<void>((resolve) => {
          released = resolve;
        });
        return PAYLOAD;
      },
      now: () => nowRef.t,
    };

    // NOTE: released() must run even when an assertion throws — a pending
    // execGh promise left dangling makes the whole test file hang instead of
    // failing (observed while verifying this test's RED state).
    try {
      // gh はまだ応答していないが、呼び出しは解決する。
      expect(await getPrChangedFiles('/repo', 2, blockingDeps)).toHaveLength(2);
      expect(calls.length).toBe(1);

      // 同一 tick 内の 2 回目も gh を増やさない(背景更新は1本に集約)。
      expect(await getPrChangedFiles('/repo', 2, blockingDeps)).toHaveLength(2);
      expect(calls.length).toBe(1);
    } finally {
      released?.();
    }
  });
});
