/**
 * OriginFetchOwner
 *
 * Single owner of the periodic `git fetch --prune origin`. The merged-code
 * restart check, its 30s restart-wait loop and the worktree/branch cleanup all
 * read the result of one fetch instead of each spawning their own.
 * NOT responsible for one-off fetches (worktree creation, pre-PR sync, ratchet).
 */
import { existsSync } from 'fs';
import { dirname, resolve } from 'path';

/** Fetch result is reused for this long; the 15-min restart check always refetches. */
export const ORIGIN_FETCH_MAX_AGE_MS = 14 * 60_000;
/** A fetch talks to the network; give it more room than a local read. */
export const ORIGIN_FETCH_TIMEOUT_MS = 120_000;

/** Runs one git command; only the exit code is read. */
export type OriginFetchRunner = (
  args: string[],
  cwd: string,
  timeoutMs: number,
) => Promise<{ code: number }>;

export interface OriginFetchOptions {
  /** Reuse a successful fetch younger than this (0 forces a fresh one). */
  maxAgeMs?: number;
  /** Clock override for tests. */
  now?: () => number;
}

const FETCH_ARGS = ['fetch', '--prune', '--quiet', 'origin'];

const lastOk = new Map<string, number>();
const inflight = new Map<string, { generation: number; job: Promise<boolean> }>();
// Bumped by invalidate so a fetch that was running meanwhile cannot record a stale success.
let generation = 0;

/**
 * Nearest ancestor holding `.git`, so the backend dir and the repo root share one key.
 * Walks the filesystem only — no process is started.
 */
function repoKey(dir: string): string {
  let cur = resolve(dir);
  for (;;) {
    if (existsSync(resolve(cur, '.git'))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return resolve(dir);
    cur = parent;
  }
}

/**
 * Make sure origin was fetched recently, fetching only when the last success is too old.
 * Failures are never remembered, so callers that must not act on stale refs see `false`.
 *
 * @param baseDir - Directory inside the repository / リポジトリ内のディレクトリ
 * @param run - Executes git / git の実行関数
 * @param opts - Max age and clock / 期限と時計
 * @returns True when refs are fresh enough, false when the fetch failed / 新しければtrue、失敗ならfalse
 */
export async function ensureOriginFetched(
  baseDir: string,
  run: OriginFetchRunner,
  opts: OriginFetchOptions = {},
): Promise<boolean> {
  const now = opts.now ?? Date.now;
  const maxAge = opts.maxAgeMs ?? ORIGIN_FETCH_MAX_AGE_MS;
  const key = repoKey(baseDir);
  const last = lastOk.get(key);
  if (maxAge > 0 && last !== undefined && now() - last < maxAge && now() >= last) return true;

  // A fetch started before an invalidation may have missed the merge that caused it: only a
  // fetch of the current generation can be shared.
  const running = inflight.get(key);
  if (running && running.generation === generation) return running.job;

  const startedGeneration = generation;
  const job = (async () => {
    try {
      const ok = (await run(FETCH_ARGS, baseDir, ORIGIN_FETCH_TIMEOUT_MS)).code === 0;
      if (ok && startedGeneration === generation) lastOk.set(key, now());
      return ok;
    } catch {
      return false;
    }
  })().finally(() => {
    if (inflight.get(key)?.job === job) inflight.delete(key);
  });
  inflight.set(key, { generation: startedGeneration, job });
  return job;
}

/** Drop remembered fetches, e.g. right after our own merge so the next boundary sees it. */
export function invalidateOriginFetch(): void {
  generation++;
  lastOk.clear();
}

/** Test helper: forget everything including in-flight jobs. */
export function resetOriginFetchOwner(): void {
  invalidateOriginFetch();
  inflight.clear();
}
