/**
 * remote-branch-prune.test
 *
 * git and gh are fakes, so no real remote is ever touched. The property under test is the
 * one that matters when it is wrong: a remote branch is deleted only when every condition
 * holds, and anything unknown keeps it.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { PullRequestHead } from '../../../../github/pr-head-lookup';

const warns: unknown[][] = [];
mock.module('../../../../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: (...args: unknown[]) => warns.push(args),
    error: () => {},
    debug: () => {},
  }),
}));

// Only the database is faked, so the default liveness check runs against the real keep-list.
const findLiveTasks = mock(async (): Promise<Array<{ id: number }>> => []);
mock.module('../../../../../config/database', () => ({
  prisma: { task: { findMany: findLiveTasks } },
}));

const { pruneClosedPrRemoteBranches, MAX_DELETE_COMMANDS_PER_CYCLE } =
  await import('./remote-branch-prune');

const TIP = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

/** Remote branches (name → tip) the fake origin reports. */
let remote: Map<string, string>;
/** branch → PRs; absent = none; null = lookup failed. */
let prs: Map<string, PullRequestHead[] | null>;
let openPrs: () => Promise<string>;
let worktrees: Array<{ path: string; normalized: string; branch: string | null }>;
let liveTasks: Set<number>;
let failedDeletes: Set<string>;
let ghCalls: string[][];
let deleteFails: boolean;
/** Overrides the answer of the per-branch re-read that precedes a delete. */
let reread: ((branch: string) => { code: number; stdout: string }) | null;
let lsRemoteCode: number;
let repoResolves: boolean;
let worktreesFail: boolean;

const line = (branch: string, tip: string) => `${tip}\trefs/heads/${branch}`;

async function git(args: string[]): Promise<{ code: number; stdout: string }> {
  if (lsRemoteCode !== 0) return { code: lsRemoteCode, stdout: '' };
  const ref = args.length > 3 ? args[3]!.replace('refs/heads/', '') : null;
  if (ref !== null && reread) return reread(ref);
  const rows = [...remote].filter(([b]) => ref === null || b === ref);
  // CRLF on purpose: git on Windows may emit it.
  return { code: 0, stdout: rows.map(([b, t]) => line(b, t)).join('\r\n') };
}

async function gh(args: string[]): Promise<string> {
  ghCalls.push(args);
  if (args[0] === 'pr') return openPrs();
  if (deleteFails) throw new Error('403');
  return '';
}

const deletes = () => ghCalls.filter((a) => a[0] === 'api');
const deletedBranches = () => deletes().map((a) => a.at(-1)!.split('/git/refs/heads/')[1]);

const run = () =>
  pruneClosedPrRemoteBranches('/repo', {
    git,
    gh,
    resolveRepo: async () => (repoResolves ? ({ owner: 'me', repo: 'app' } as never) : null),
    listPullRequestsForHead: async (_dir, branch) => (prs.has(branch) ? prs.get(branch)! : []),
    listWorktrees: async () => {
      if (worktreesFail) throw new Error('git missing');
      return worktrees;
    },
    isTaskLive: async (id) => liveTasks.has(id),
    failedDeletes,
  });

const pr = (branch: string, state: string, oid = TIP, number = 7): PullRequestHead => ({
  number,
  state,
  headRefName: branch,
  headRefOid: oid,
});

/** A remote branch with one PR in the given state at the given head. */
function branchWithPr(branch: string, state = 'CLOSED', oid = TIP): void {
  remote.set(branch, TIP);
  prs.set(branch, [pr(branch, state, oid)]);
}

const openList = (n: number) =>
  JSON.stringify(
    Array.from({ length: n }, (_, i) => ({
      number: i + 1,
      headRefName: `other-${i}`,
      baseRefName: 'develop',
    })),
  );

beforeEach(() => {
  remote = new Map();
  prs = new Map();
  openPrs = async () => '[]';
  worktrees = [];
  liveTasks = new Set();
  failedDeletes = new Set();
  ghCalls = [];
  warns.length = 0;
  deleteFails = false;
  reread = null;
  lsRemoteCode = 0;
  repoResolves = true;
  worktreesFail = false;
});

describe('pruneClosedPrRemoteBranches', () => {
  test('scene 1: deletes the branch of a closed PR', async () => {
    branchWithPr('feature/t123-x', 'CLOSED');
    const result = await run();
    expect(deletes()).toEqual([
      ['api', '-X', 'DELETE', 'repos/me/app/git/refs/heads/feature/t123-x'],
    ]);
    expect(result.deleted).toEqual(['feature/t123-x']);
  });

  test('scene 2: deletes the branch of a merged PR', async () => {
    branchWithPr('bugfix/t123-x', 'MERGED');
    await run();
    expect(deletedBranches()).toEqual(['bugfix/t123-x']);
  });

  test('scene 3: keeps a branch with an open PR', async () => {
    remote.set('feature/t123-x', TIP);
    prs.set('feature/t123-x', [
      pr('feature/t123-x', 'CLOSED'),
      pr('feature/t123-x', 'OPEN', TIP, 8),
    ]);
    await run();
    expect(deletes()).toHaveLength(0);
  });

  test('scene 4: keeps a branch that moved past the PR head', async () => {
    branchWithPr('feature/t123-x', 'CLOSED', OTHER);
    await run();
    expect(deletes()).toHaveLength(0);
  });

  test('scene 5: keeps a branch without a PR', async () => {
    remote.set('feature/t123-x', TIP);
    await run();
    expect(deletes()).toHaveLength(0);
  });

  test('scene 6: keeps the branch of a live task with a worktree', async () => {
    branchWithPr('feature/t123-x');
    branchWithPr('chore/t124-y');
    liveTasks = new Set([123, 124]);
    worktrees = [
      { path: '/w/a', normalized: '/w/a', branch: 'feature/t123-x' },
      { path: '/w/task-124-abc', normalized: '/w/task-124-abc', branch: null },
    ];
    await run();
    expect(deletes()).toHaveLength(0);
  });

  test('scene 7: keeps branches the system did not name', async () => {
    for (const name of [
      'pr1892',
      'local/develop',
      'archive/t123-x',
      'dependabot/npm_and_yarn/react-79a4919ad3',
      'update-lockfiles',
      'refactor/t123-x',
      'feature/T123-X',
      'feature/t123-ｘ',
    ]) {
      branchWithPr(name);
    }
    await run();
    expect(deletes()).toHaveLength(0);
  });

  test('scene 8: keeps develop and main', async () => {
    branchWithPr('develop', 'MERGED');
    branchWithPr('main', 'MERGED');
    await run();
    expect(deletes()).toHaveLength(0);
  });

  test('scene 9: deletes nothing when a PR lookup fails', async () => {
    branchWithPr('feature/t123-x');
    remote.set('feature/t124-y', TIP);
    prs.set('feature/t124-y', null);
    const result = await run();
    expect(deletes()).toHaveLength(0);
    expect(result.skipped).toBe('pr-lookup-failed');
  });

  test('keeps a branch that an open PR uses as base', async () => {
    branchWithPr('feature/t123-x');
    openPrs = async () =>
      JSON.stringify([{ number: 9, headRefName: 'stacked', baseRefName: 'feature/t123-x' }]);
    await run();
    expect(deletes()).toHaveLength(0);
  });

  test('deletes nothing when the open PR list fails', async () => {
    branchWithPr('feature/t123-x');
    const answers = [
      async () => Promise.reject(new Error('gh down')),
      async () => '',
      async () => 'not json',
      async () => '[{"number":1}]',
    ];
    for (const answer of answers) {
      openPrs = answer;
      expect((await run()).skipped).toBe('open-pr-list-failed');
    }
    expect(deletes()).toHaveLength(0);
  });

  test('deletes nothing when the open PR list is truncated', async () => {
    branchWithPr('feature/t123-x');
    openPrs = async () => openList(200);
    await run();
    expect(deletes()).toHaveLength(0);
    openPrs = async () => openList(199);
    await run();
    expect(deletes()).toHaveLength(1);
  });

  test('issues at most 5 delete commands per cycle', async () => {
    for (let i = 1; i <= 7; i++) branchWithPr(`feature/t${i}-x`);
    await run();
    expect(MAX_DELETE_COMMANDS_PER_CYCLE).toBe(5);
    expect(deletes()).toHaveLength(5);
  });

  test('moves failed deletions behind the others', async () => {
    for (let i = 1; i <= 7; i++) branchWithPr(`feature/t${i}-x`);
    deleteFails = true;
    expect((await run()).deleted).toEqual([]);
    ghCalls = [];
    await run();
    expect(deletedBranches()).toEqual([
      'feature/t6-x',
      'feature/t7-x',
      'feature/t1-x',
      'feature/t2-x',
      'feature/t3-x',
    ]);
    // A success forgets the failure.
    deleteFails = false;
    ghCalls = [];
    await run();
    expect(failedDeletes.size).toBe(2);
  });

  test('skips a branch whose tip changed or became unreadable', async () => {
    branchWithPr('feature/t123-x');
    const answers = [
      () => ({ code: 0, stdout: line('feature/t123-x', OTHER) }),
      () => ({ code: 128, stdout: '' }),
      () => ({ code: 0, stdout: '' }),
    ];
    for (const answer of answers) {
      reread = answer;
      await run();
    }
    expect(deletes()).toHaveLength(0);
  });

  test('deletes nothing when the repository cannot be read', async () => {
    branchWithPr('feature/t123-x');
    // -1 is what a timed-out git looks like.
    lsRemoteCode = -1;
    expect((await run()).skipped).toBe('ls-remote-failed');
    lsRemoteCode = 0;
    repoResolves = false;
    expect((await run()).skipped).toBe('repo-unresolved');
    repoResolves = true;
    worktreesFail = true;
    expect((await run()).skipped).toBe('worktree-list-failed');
    expect(deletes()).toHaveLength(0);
  });

  test('keeps a branch when the task liveness check throws', async () => {
    branchWithPr('feature/t123-x');
    worktrees = [{ path: '/w/a', normalized: '/w/a', branch: 'feature/t123-x' }];
    await pruneClosedPrRemoteBranches('/repo', {
      git,
      gh,
      resolveRepo: async () => ({ owner: 'me', repo: 'app' }) as never,
      listPullRequestsForHead: async (_dir, branch) => prs.get(branch) ?? [],
      listWorktrees: async () => worktrees,
      isTaskLive: async () => {
        throw new Error('db down');
      },
      failedDeletes,
    });
    expect(deletes()).toHaveLength(0);
  });

  test('the default liveness check asks the keep-list about the task of the branch', async () => {
    branchWithPr('feature/t123-x');
    worktrees = [{ path: '/w/a', normalized: '/w/a', branch: 'feature/t123-x' }];
    const runWithDefault = () =>
      pruneClosedPrRemoteBranches('/repo', {
        git,
        gh,
        resolveRepo: async () => ({ owner: 'me', repo: 'app' }) as never,
        listPullRequestsForHead: async (_dir, branch) => prs.get(branch) ?? [],
        listWorktrees: async () => worktrees,
        failedDeletes,
      });
    findLiveTasks.mockImplementationOnce(async () => [{ id: 123 }]);
    await runWithDefault();
    expect(findLiveTasks.mock.calls.at(-1)).toEqual([
      expect.objectContaining({ where: expect.objectContaining({ id: { in: [123] } }) }),
    ] as never);
    findLiveTasks.mockImplementationOnce(async () => Promise.reject(new Error('db down')));
    await runWithDefault();
    expect(deletes()).toHaveLength(0);
    // No live task: the same branch is now deleted.
    await runWithDefault();
    expect(deletes()).toHaveLength(1);
  });

  test('does not call gh when there is no candidate', async () => {
    remote.set('develop', TIP);
    await run();
    remote.clear();
    await run();
    expect(ghCalls).toHaveLength(0);
  });

  test('logs one warn line per deleted branch', async () => {
    branchWithPr('feature/t1-x');
    remote.set('feature/t2-x', TIP);
    prs.set('feature/t2-x', [
      pr('feature/t2-x', 'CLOSED', TIP, 11),
      pr('feature/t2-x', 'MERGED', TIP, 12),
      pr('feature/t2-x', 'CLOSED', OTHER, 99),
    ]);
    await run();
    expect(warns.map((w) => w[0])).toEqual([
      { branch: 'feature/t1-x', pr: 7 },
      { branch: 'feature/t2-x', pr: 12 },
    ]);
  });
});
