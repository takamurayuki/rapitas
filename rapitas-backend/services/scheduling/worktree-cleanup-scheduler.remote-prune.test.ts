/**
 * worktree-cleanup-scheduler.remote-prune.test
 *
 * From the production entry point (start → runCleanup) down to the delete command of the
 * remote branch prune. git and gh are fakes; the task liveness check is the real default,
 * backed by a mocked keep-list.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../config', () => ({ getProjectRoot: () => '/default-root' }));
mock.module('../agents/orchestrator/git-operations/worktree/worktree-ops', () => ({
  ensureGitRepository: mock(),
  validateAndSetupRemote: mock(),
  rmDirWithRetry: mock(),
  createWorktree: mock(),
  removeWorktree: mock(),
  cleanupStaleWorktrees: mock(),
  cleanupOrphanedWorktrees: async () => 0,
}));

let taskIsLive = false;
const liveTaskWorktreePaths = mock(async (paths: readonly string[]) =>
  taskIsLive ? new Set(paths) : new Set<string>(),
);
// Mirror every export of the module.
mock.module('../agents/worktree-keep-list', () => ({
  TERMINAL_STATUSES: ['done', 'completed', 'cancelled'],
  parseTaskIdFromWorktreeName: mock(),
  computeWorktreeKeepPaths: mock(),
  liveTaskWorktreePaths,
}));

const real =
  await import('../agents/orchestrator/git-operations/branch-hygiene/remote-branch-prune');

const TIP = 'c'.repeat(40);
let ghCalls: string[][] = [];
let cycleDone: () => void = () => {};

mock.module('../agents/orchestrator/git-operations/branch-hygiene', () => ({
  pruneMergedLocalBranches: async () => ({ examined: 0, deleted: [], kept: 0 }),
  sweepIdleWorktrees: async () => ({ examined: 0, removed: [], kept: [] }),
  sweepScratchFiles: async () => ({ removed: [] }),
  isWorkPreserved: mock(),
  pruneClosedPrRemoteBranches: async (dir: string) => {
    try {
      return await real.pruneClosedPrRemoteBranches(dir, {
        git: async () => ({ code: 0, stdout: `${TIP}\trefs/heads/feature/t123-x\n` }),
        gh: async (args) => {
          ghCalls.push(args);
          return args[0] === 'pr' ? '[]' : '';
        },
        resolveRepo: async () => ({ owner: 'me', repo: 'app' }) as never,
        listPullRequestsForHead: async () => [
          { number: 3, state: 'CLOSED', headRefName: 'feature/t123-x', headRefOid: TIP },
        ],
        listWorktrees: async () => [
          { path: '/w/task-123-abc', normalized: '/w/task-123-abc', branch: 'feature/t123-x' },
        ],
      });
    } finally {
      cycleDone();
    }
  },
}));

const { WorktreeCleanupScheduler } = await import('./worktree-cleanup-scheduler');

async function firstCycle(): Promise<void> {
  const done = new Promise<void>((resolve) => {
    cycleDone = resolve;
  });
  const scheduler = new WorktreeCleanupScheduler();
  scheduler.start(60 * 60_000, '/repo');
  await done;
  scheduler.stop();
}

const deletes = () => ghCalls.filter((a) => a[0] === 'api');

beforeEach(() => {
  ghCalls = [];
  taskIsLive = false;
  liveTaskWorktreePaths.mockClear();
});

describe('WorktreeCleanupScheduler.start → remote branch prune', () => {
  test('a cleanup cycle deletes the branch of a closed PR', async () => {
    await firstCycle();
    expect(deletes()).toEqual([
      ['api', '-X', 'DELETE', 'repos/me/app/git/refs/heads/feature/t123-x'],
    ]);
  });

  test('a cleanup cycle keeps the branch of a live task', async () => {
    taskIsLive = true;
    await firstCycle();
    expect(liveTaskWorktreePaths).toHaveBeenCalledWith(['task-123-probe']);
    expect(deletes()).toHaveLength(0);
  });
});
