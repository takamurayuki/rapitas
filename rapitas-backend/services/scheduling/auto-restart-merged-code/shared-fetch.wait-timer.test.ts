/**
 * shared-fetch.wait-timer.test
 *
 * The 30 s restart-wait path end to end through the REAL scheduler class: the 15 min poll
 * (runOnce) sees merged code, noteAhead → tickRestartWait begins the wait and arms the
 * poll timer, and each timer fire runs evaluateBoundaryRestart → runBoundaryRestart →
 * fetchAndCountAhead. Only the git process, the snapshot source and the database are
 * replaced. Without the timer wiring the fires below never happen, so these tests fail
 * if ensurePollTimer is disabled, if the callback forces its own fetch, or if the wait
 * never begins.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'wait-timer-'));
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
    // A schema change starts the wait at once, without the 30 min of waiting.
    if (args[0] === 'diff') return 'rapitas-backend/prisma/schema/task.prisma\n';
    return '';
  },
}));
// A degraded snapshot ends every evaluation right after the fetch, before any restart gate.
mock.module('../../../routes/agents/system/agent-system-router', () => ({
  getAgentSystemSnapshot: async () => ({
    activeExecutions: 0,
    runningExecutions: 0,
    queueDepth: 0,
    isShuttingDown: false,
    activeExecutionsDegraded: true,
  }),
}));
mock.module('../../../config/database', () => ({
  prisma: { themeAutoRun: { findMany: async () => [] } },
}));

const { AutoRestartMergedCodeScheduler } = await import('./index');
const { RESTART_WAIT_POLL_MS } = await import('./boundary/restart-timing-config');
const { isRestartWaitActive, resetRestartWaitCache } = await import('./restart-wait');
const { resetOriginFetchOwner, invalidateOriginFetch } =
  await import('../origin-fetch/origin-fetch-owner');

const fetches = () => gitCalls.filter((a) => a[0] === 'fetch').length;
const revLists = () => gitCalls.filter((a) => a[0] === 'rev-list').length;

/** Timer callbacks registered at the wait poll period, captured instead of really waiting. */
const waitTimers: Array<() => void> = [];
const realSetInterval = globalThis.setInterval;
function captureWaitTimers() {
  globalThis.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === RESTART_WAIT_POLL_MS) {
      waitTimers.push(fn);
      return { unref() {}, ref() {} } as unknown as ReturnType<typeof setInterval>;
    }
    return realSetInterval(fn, ms, ...rest);
  }) as typeof setInterval;
}
const settle = () => new Promise((r) => setTimeout(r, 30));

function newScheduler() {
  const scheduler = new AutoRestartMergedCodeScheduler();
  (scheduler as unknown as { startupCommit: string }).startupCommit = 'abc1234';
  return scheduler;
}

beforeEach(() => {
  // The wait state lives in files that outlive a test; only the toggle must stay.
  for (const f of readdirSync(dataDir)) {
    if (f !== '.auto-restart-merged-code-enabled') rmSync(join(dataDir, f), { force: true });
  }
  gitCalls.length = 0;
  waitTimers.length = 0;
  fetchFails = false;
  resetOriginFetchOwner();
  resetRestartWaitCache();
  captureWaitTimers();
});
afterEach(() => {
  globalThis.setInterval = realSetInterval;
  resetRestartWaitCache();
});

describe('the 30 s restart-wait timer reaches the shared fetch', () => {
  test('the poll begins the wait and arms exactly one timer at the 30 s period', async () => {
    await newScheduler().runOnce();
    expect(isRestartWaitActive()).toBe(true);
    expect(waitTimers).toHaveLength(1);
  });

  test('every timer fire evaluates the boundary on the poll’s fetch: one fetch, one count per fire', async () => {
    await newScheduler().runOnce();
    expect(fetches()).toBe(1);
    const countsBefore = revLists();
    for (let i = 0; i < 5; i++) {
      waitTimers[0]!();
      await settle();
    }
    expect(revLists()).toBe(countsBefore + 5); // the timer really ran the evaluation
    expect(fetches()).toBe(1); // and never forced a fetch of its own
  });

  test('after our own merge invalidates, the next fire fetches once and later fires reuse it', async () => {
    await newScheduler().runOnce();
    invalidateOriginFetch();
    for (let i = 0; i < 3; i++) {
      waitTimers[0]!();
      await settle();
    }
    expect(fetches()).toBe(2);
  });

  test('a failed fetch in a fire skips that evaluation and the next fire retries', async () => {
    await newScheduler().runOnce();
    invalidateOriginFetch();
    fetchFails = true;
    const counts = revLists();
    waitTimers[0]!();
    await settle();
    expect(revLists()).toBe(counts);
    fetchFails = false;
    waitTimers[0]!();
    await settle();
    expect(revLists()).toBe(counts + 1);
    expect(fetches()).toBe(3);
  });

  test('overlapping fires run one evaluation at a time (in-flight guard)', async () => {
    await newScheduler().runOnce();
    const counts = revLists();
    waitTimers[0]!();
    waitTimers[0]!();
    await settle();
    expect(revLists()).toBe(counts + 1);
  });
});
