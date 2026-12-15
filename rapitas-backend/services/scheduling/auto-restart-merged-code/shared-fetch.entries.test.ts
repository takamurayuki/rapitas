/**
 * shared-fetch.entries.test
 *
 * The production entries that ask "is origin ahead of this process" — the periodic
 * poller (runPollerCycle) and the task-boundary / 30 s restart-wait evaluation
 * (runBoundaryRestart, the callback tickRestartWait polls) — reach `git fetch` through the
 * shared owner. Only the git process (runGitCommand) is replaced, so every real layer
 * between the entry and the fetch runs. Each row below would go unnoticed if an entry forced
 * its own fetch, invalidated after fetching, ignored the shared result, or keyed it by
 * another directory.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'shared-fetch-'));
const originalDataDir = process.env.RAPITAS_DATA_DIR;
process.env.RAPITAS_DATA_DIR = dataDir;
writeFileSync(join(dataDir, '.auto-restart-merged-code-enabled'), 'true');
afterAll(() => {
  if (originalDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = originalDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const gitCalls: string[][] = [];
let fetchFails = false;
const realGitExec = await import('../../github/git-exec');
mock.module('../../github/git-exec', () => ({
  ...realGitExec,
  runGitCommand: async (args: string[]) => {
    gitCalls.push(args);
    if (args[0] === 'fetch') {
      if (fetchFails) throw new Error('network down');
      return '';
    }
    if (args[0] === 'rev-list') return '2\n';
    if (args[0] === 'diff') return 'rapitas-frontend/app/page.tsx\n'; // non-machinery: batched
    return '';
  },
}));

const { runPollerCycle } = await import('./boundary/poller-restart');
const { tickRestartWait } = await import('./restart-wait');
const { runBoundaryRestart } = await import('./boundary/boundary-restart');
const { ensureOriginFetched, invalidateOriginFetch, resetOriginFetchOwner } =
  await import('../origin-fetch/origin-fetch-owner');

const fetches = () => gitCalls.filter((a) => a[0] === 'fetch').length;
const revLists = () => gitCalls.filter((a) => a[0] === 'rev-list').length;

/** A degraded snapshot ends every entry right after the fetch, before any gate. */
const snapshot = async () => ({
  activeExecutionsDegraded: true,
  isShuttingDown: false,
  activeExecutions: 0,
  runningExecutions: 0,
  queueDepth: 0,
});
const base = () => ({
  startupCommit: 'abc1234',
  getSnapshot: snapshot,
  state: { lastBoundaryWaitReason: null, idlePollsWithBatchedMerge: 0 },
  noteAhead: async () => {},
});
const poller = () => runPollerCycle({ ...base(), evaluateBoundary: async () => false });
const boundary = () => runBoundaryRestart(base());

const realNow = Date.now;
beforeEach(() => {
  gitCalls.length = 0;
  fetchFails = false;
  Date.now = realNow;
  resetOriginFetchOwner();
});

describe('entries share one origin fetch', () => {
  test('the 15 min poller and the boundary evaluation after it make one fetch, two counts', async () => {
    await poller();
    await boundary();
    expect(fetches()).toBe(1);
    expect(revLists()).toBe(2);
  });

  test('the 30 s restart-wait evaluation never forces its own fetch', async () => {
    await poller();
    for (let i = 0; i < 20; i++) await boundary(); // 20 polls ≈ 10 min of the wait loop
    expect(fetches()).toBe(1);
  });

  test('the poller does not invalidate the result it just fetched', async () => {
    await poller();
    await poller();
    expect(fetches()).toBe(1);
  });

  test('after our own merge invalidates, the next entry fetches again, once', async () => {
    await boundary();
    invalidateOriginFetch();
    await boundary();
    await poller();
    expect(fetches()).toBe(2);
  });

  test('just inside the 14 min window nothing is fetched, at the window the next entry fetches', async () => {
    const t0 = realNow();
    Date.now = () => t0;
    await boundary();
    Date.now = () => t0 + 14 * 60_000 - 1;
    await boundary();
    expect(fetches()).toBe(1);
    Date.now = () => t0 + 14 * 60_000;
    await boundary();
    expect(fetches()).toBe(2);
  });

  test('a failed fetch skips the tick, is not cached, and the next entry retries', async () => {
    fetchFails = true;
    expect(await boundary()).toBe(false);
    expect(revLists()).toBe(0);
    fetchFails = false;
    await poller();
    expect(fetches()).toBe(2);
    expect(revLists()).toBe(1);
  });

  test('another caller from a parent directory of the same repository reuses the entries result', async () => {
    await poller();
    let ownFetches = 0;
    const reused = await ensureOriginFetched(resolve(process.cwd(), '..'), async () => {
      ownFetches++;
      return { code: 0 };
    });
    expect(reused).toBe(true);
    expect(ownFetches).toBe(0);
  });

  test('no startup commit: no git process at all', async () => {
    await runBoundaryRestart({ ...base(), startupCommit: null });
    await runPollerCycle({ ...base(), startupCommit: null, evaluateBoundary: async () => false });
    expect(gitCalls).toEqual([]);
  });

  test('tickRestartWait itself starts no git process: the fetch belongs to its evaluate callback', async () => {
    await tickRestartWait({
      aheadCount: 0,
      changedPaths: [],
      lastRestartAt: 0,
      evaluate: boundary,
      listRunningThemeIds: async () => [],
    } as never);
    expect(gitCalls).toEqual([]);
  });
});
