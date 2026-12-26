/**
 * deploy-now.fetch-limit.test
 *
 * A deploy request or its inspection never reuses the cached fetch window: both
 * ask `fetchAndCountAhead` with limit 0, and without a startup commit neither
 * fetches at all. Split from deploy-now.test.ts (line limit).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const aheadCalls: unknown[][] = [];
// All five exports: `mock.module` replaces the whole module process-wide.
mock.module('./git-io', () => ({
  captureStartupCommit: async () => 'abc1234',
  listChangedPaths: async () => [],
  fetchAndCountAhead: async (...args: unknown[]) => {
    aheadCalls.push(args);
    return 0; // nothing waiting: the call returns right after the fetch
  },
  isWorkingTreeClean: async () => true,
  fastForwardToRemote: async () => true,
}));
mock.module('./dependency-preflight', () => ({
  DEPENDENCY_LOCKFILES: [],
  readPinnedBunVersion: () => '1.3.13',
  checkDependencyToolchain: () => null,
  dependencyGate: async () => null,
}));
mock.module('../../../routes/agents/system/agent-system-router', () => ({
  getAgentSystemSnapshot: async () => ({}),
}));
mock.module('../../agents/agent-process-tracker', () => ({
  countLiveTrackedProcesses: () => 0,
}));
mock.module('../../workflow/auto-merge-watcher', () => ({
  AutoMergeWatcher: { getInstance: () => ({ isMerging: () => false }) },
}));
mock.module('../../communication/notification-service', () => ({
  createNotification: async () => {},
}));
mock.module('../../system/shutdown-sequence', () => ({
  scheduleShutdownSequence: () => {},
  isShutdownScheduled: () => false,
}));

const { deployNow, inspectDeploy } = await import('./deploy-now');

beforeEach(() => {
  aheadCalls.length = 0;
});

describe('fetch freshness', () => {
  test('deployNow asks for a fresh fetch: limit 0, never the cached window', async () => {
    expect(await deployNow('abc1234')).toMatchObject({
      deployed: false,
      reason: 'nothing-to-activate',
    });
    expect(aheadCalls).toEqual([['abc1234', 'develop', 0]]);
  });

  test('inspectDeploy asks for a fresh fetch: limit 0 too', async () => {
    expect(await inspectDeploy('abc1234')).toMatchObject({
      ready: false,
      reason: 'nothing-to-activate',
    });
    expect(aheadCalls).toEqual([['abc1234', 'develop', 0]]);
  });

  test('no startup commit: no fetch at all', async () => {
    await deployNow(null);
    await inspectDeploy(null);
    expect(aheadCalls).toEqual([]);
  });
});
