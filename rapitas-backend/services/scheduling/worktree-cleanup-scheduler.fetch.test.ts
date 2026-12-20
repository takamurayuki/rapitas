/**
 * worktree-cleanup-scheduler.fetch.test
 *
 * One REAL cleanup cycle (start → runCleanup → idle sweep → branch prune, against a real
 * git repository with a local origin) counts how many `git fetch --prune origin` it
 * starts: one for the whole cycle, and none that deletes anything when the fetch fails.
 * Only the DB-bound task cleanup and the scratch sweep are replaced.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  setSystemTime,
  test,
} from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

setDefaultTimeout(60_000);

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

const realSweep =
  await import('../agents/orchestrator/git-operations/branch-hygiene/worktree-sweep');
const realPrune =
  await import('../agents/orchestrator/git-operations/branch-hygiene/local-branch-prune');
const realWork =
  await import('../agents/orchestrator/git-operations/branch-hygiene/work-preserved');

const fetches: string[][] = [];
const outcomes: { sweep?: string; prune?: string } = {};
let ranGit: (args: string[], cwd: string) => { code: number; stdout: string };
const git = async (args: string[], cwd: string) => {
  if (args[0] === 'fetch') fetches.push(args);
  return ranGit(args, cwd);
};
const noPrs = async () => [];

mock.module('../agents/orchestrator/git-operations/branch-hygiene', () => ({
  pruneMergedLocalBranches: async (dir: string) => {
    const r = await realPrune.pruneMergedLocalBranches(dir, { git, lookupPrs: noPrs });
    outcomes.prune = r.skipped ?? 'ran';
    return r;
  },
  sweepIdleWorktrees: async (dir: string) => {
    const r = await realSweep.sweepIdleWorktrees(dir, { git, lookupPrs: noPrs });
    outcomes.sweep = r.skipped ?? 'ran';
    return r;
  },
  sweepScratchFiles: async () => ({ removed: [] }),
  pruneClosedPrRemoteBranches: async () => ({ examined: 0, deleted: [] }),
  isWorkPreserved: realWork.isWorkPreserved,
}));

const { resetOriginFetchOwner } = await import('./origin-fetch/origin-fetch-owner');
const { WorktreeCleanupScheduler } = await import('./worktree-cleanup-scheduler');

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });

let root: string;
let work: string;
beforeEach(() => {
  fetches.length = 0;
  outcomes.sweep = outcomes.prune = undefined;
  resetOriginFetchOwner();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-cleanup-fetch-')));
  const origin = join(root, 'origin.git');
  work = join(root, 'work');
  sh(root, 'init', '--bare', '-b', 'develop', origin);
  sh(root, 'clone', origin, work);
  sh(work, 'config', 'user.email', 't@example.com');
  sh(work, 'config', 'user.name', 't');
  sh(work, 'commit', '--allow-empty', '-m', 'init');
  sh(work, 'push', 'origin', 'HEAD:develop');
  ranGit = (args, cwd) => {
    try {
      return {
        code: 0,
        stdout: execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }),
      };
    } catch {
      return { code: 1, stdout: '' };
    }
  };
});
afterEach(() => {
  setSystemTime();
  rmSync(root, { recursive: true, force: true });
});

/** Start the scheduler and wait until its first cycle finished the prune. */
async function firstCycle(): Promise<void> {
  const scheduler = new WorktreeCleanupScheduler();
  scheduler.start(60 * 60_000, work);
  for (let i = 0; i < 400 && outcomes.prune === undefined; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  scheduler.stop();
}

describe('WorktreeCleanupScheduler.start → runCleanup fetch count', () => {
  test('the sweep and the prune of one cycle share a single fetch', async () => {
    await firstCycle();
    expect(outcomes).toEqual({ sweep: 'ran', prune: 'ran' });
    expect(fetches).toHaveLength(1);
    expect(fetches[0]).toContain('--prune');
  });

  test('a fetch that fails just before the cycle skips both and deletes nothing', async () => {
    sh(work, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
    sh(work, 'branch', 'feature/leftover');
    await firstCycle();
    expect(outcomes).toEqual({ sweep: 'fetch-failed', prune: 'fetch-failed' });
    // A failure is not cached, so each of the two callers may try once; never more.
    expect(fetches.length).toBeLessThanOrEqual(2);
    expect(sh(work, 'branch', '--list', 'feature/leftover')).toContain('feature/leftover');
  });
});

describe('WorktreeCleanupScheduler.start → runCleanup interrupted worktree', () => {
  test('the cycle removes an interrupted initializing worktree', async () => {
    writeFileSync(join(work, 'README.md'), 'x\n');
    sh(work, 'add', 'README.md');
    sh(work, 'commit', '-m', 'a file');
    sh(work, 'push', 'origin', 'HEAD:develop');
    const dir = join(work, '.worktrees', 'triage-a');
    sh(work, 'worktree', 'add', '--no-checkout', '--detach', dir, 'origin/develop');
    sh(work, 'worktree', 'lock', '--reason', 'initializing', dir);
    setSystemTime(new Date(Date.now() + 25 * 60 * 60 * 1000));

    await firstCycle();

    expect(existsSync(dir)).toBe(false);
    expect(sh(work, 'worktree', 'list', '--porcelain')).not.toContain('triage-a');
  });
});
