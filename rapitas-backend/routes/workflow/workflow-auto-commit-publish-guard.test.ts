/**
 * workflow-auto-commit-publish-guard tests — the base sync never publishes a
 * revision the gate did not verify: a moved HEAD is re-gated, conflicts and
 * re-verification failures withhold, and a HEAD mismatch is refused.
 */
import { beforeEach, expect, mock, test } from 'bun:test';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
let syncFixture = { status: 'clean', changedFiles: 0, conflicts: [] as string[], detail: '' };
mock.module('../../services/workflow/pre-pr-base-sync', () => ({
  syncBaseIntoBranch: () => Promise.resolve({ ...syncFixture }),
}));
let headFixture: string | null = A;
let dirtyQueue: Array<string[] | null> = [];
mock.module('./workflow-auto-commit-presave', () => ({
  readHeadRevision: () => Promise.resolve(headFixture),
  listWorkingTreeChanges: () => Promise.resolve(dirtyQueue.length ? dirtyQueue.shift()! : []),
}));
const gateCalls: number[] = [];
let gateFixture: {
  ok: boolean;
  verdict: 'pass' | 'fail' | 'unknown';
  result: null | {
    ok: boolean;
    unverifiable?: boolean;
    summary: string;
    checks: never[];
    changedFiles: never[];
  };
} = { ok: true, verdict: 'pass', result: null };
mock.module('../../services/agents/verification/verification-gate', () => ({
  runVerificationGate: (taskId: number) => {
    gateCalls.push(taskId);
    return Promise.resolve(gateFixture);
  },
}));
// The published head and open-PR lookup the guard reads for a PR-only retry.
let publishedHead: string | null = null;
mock.module(
  '../../services/agents/orchestrator/git-operations/pr/create/remote-branch-head',
  () => ({
    readLocalBranchHead: async () => publishedHead,
    readRemoteBranchHead: async () => publishedHead,
    isBranchAlreadyPublished: async () => publishedHead !== null,
  }),
);
mock.module('../../config/database', () => ({
  prisma: { gitHubPullRequest: { findFirst: async () => null } },
}));
const messages: string[] = [];
const notified: string[] = [];
mock.module('../../services/workflow/auto-merge-notify', () => ({
  notify: (n: { type: string; message: string }) => {
    notified.push(n.type);
    messages.push(n.message);
    return Promise.resolve();
  },
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

const { syncAndReverifyBeforePublish } = await import('./workflow-auto-commit-publish-guard');
const run = (verdict: 'pass' | 'fail' | 'unknown' = 'pass') =>
  syncAndReverifyBeforePublish({
    taskId: 9,
    gitCwd: 'C:/wt',
    baseBranch: 'develop',
    verifiedRevision: A,
    verdict,
    branchName: 'feature/x',
  });

beforeEach(() => {
  gateCalls.length = 0;
  notified.length = 0;
  gateFixture = { ok: true, verdict: 'pass', result: null };
  syncFixture = { status: 'clean', changedFiles: 0, conflicts: [], detail: '' };
  headFixture = A;
  dirtyQueue = [];
  publishedHead = null;
  messages.length = 0;
});

test('a dirty tree after the gate withholds publication before any sync', async () => {
  dirtyQueue = [[' M rapitas-backend/x.ts']];
  const r = await run('unknown');
  expect(r.ok).toBe(false);
  expect(r.dirtyPaths).toEqual([' M rapitas-backend/x.ts']);
  expect(r.error).toContain('未コミット・未追跡');
  expect(gateCalls).toEqual([]);
  expect(r.baseSync.status).toBe('skipped');
  // task 1099: a withheld publish must never read as 'unknown' (draft-permitted).
  expect(r.verdict).toBe('fail');
});

test('a dirty tree left by the sync withholds publication even after a passing re-gate', async () => {
  syncFixture = { status: 'clean', changedFiles: 2, conflicts: [], detail: 'merged' };
  headFixture = B;
  dirtyQueue = [[], ['?? rapitas-backend/leftover.ts']];
  const r = await run();
  expect(gateCalls).toEqual([9]);
  expect(r.ok).toBe(false);
  expect(r.dirtyPaths).toEqual(['?? rapitas-backend/leftover.ts']);
  expect(r.error).toContain('base 取り込み後');
});

test('unreadable git status is treated as unverifiable state: withhold', async () => {
  dirtyQueue = [null];
  const r = await run();
  expect(r.ok).toBe(false);
  expect(r.dirtyPaths).toEqual([]);
});

test('already up to date: no re-gate, HEAD equals the verified revision → ok', async () => {
  // task 1099: no regate runs, so the caller's own pre-guard verdict passes through unchanged.
  const r = await run('unknown');
  expect(r).toMatchObject({ ok: true, reverified: false, verifiedRevision: A, headRevision: A });
  expect(gateCalls).toEqual([]);
  expect(r.verdict).toBe('unknown');
});

test('merge moved HEAD: re-gate on the final code, then publish the new HEAD', async () => {
  syncFixture = { status: 'clean', changedFiles: 4, conflicts: [], detail: 'merged' };
  headFixture = B;
  gateFixture = { ok: true, verdict: 'unknown', result: null };
  const r = await run('pass');
  expect(gateCalls).toEqual([9]);
  expect(r).toMatchObject({ ok: true, reverified: true, verifiedRevision: B, headRevision: B });
  // task 1099: the regate's verdict overrides the pre-guard verdict.
  expect(r.verdict).toBe('unknown');
});

test('re-gate failure withholds publication and reports blocked/unverifiable', async () => {
  syncFixture = { status: 'clean', changedFiles: 1, conflicts: [], detail: 'merged' };
  headFixture = B;
  gateFixture = {
    ok: false,
    verdict: 'fail',
    result: {
      ok: false,
      unverifiable: true,
      summary: 'runtime=UNVERIFIED',
      checks: [],
      changedFiles: [],
    },
  };
  const r = await run();
  expect(r.ok).toBe(false);
  expect(r.verificationBlocked).toBe(true);
  expect(r.verificationUnverifiable).toBe(true);
  expect(r.error).toContain('再検証に失敗');
  expect(r.verifiedRevision).toBe(A);
  expect(r.verdict).toBe('fail');
});

test('unresolved conflict: withheld + notified, no gate call', async () => {
  syncFixture = {
    status: 'conflict_unresolved',
    changedFiles: 0,
    conflicts: ['x.ts'],
    detail: 'c',
  };
  const r = await run('unknown');
  expect(r.ok).toBe(false);
  expect(r.error).toContain('マージ競合');
  expect(notified).toEqual(['base_sync_conflict_unresolved']);
  expect(gateCalls).toEqual([]);
  expect(r.verdict).toBe('fail');
});

test('unresolved conflict: the blocking result carries a typed conflictRecord', async () => {
  syncFixture = {
    status: 'conflict_unresolved',
    changedFiles: 0,
    conflicts: ['x.ts', 'y.ts'],
    detail: 'c',
  };
  const r = await run('unknown');
  // 'C:/wt' is not a repository, so no git facts are readable → every file is `other`.
  const record = (r.baseSync as { conflictRecord?: unknown }).conflictRecord;
  expect(record).toMatchObject({
    version: 1,
    baseBranch: 'develop',
    files: [
      { path: 'x.ts', type: 'other' },
      { path: 'y.ts', type: 'other' },
    ],
    nextEntry: 'resolve_conflicts_first',
  });
  expect(r.baseSync.conflicts).toEqual(['x.ts', 'y.ts']);
  expect(notified).toEqual(['base_sync_conflict_unresolved']);
});

test('a reverify failure carries no conflictRecord', async () => {
  syncFixture = { status: 'reverify_failed', changedFiles: 1, conflicts: [], detail: 'r' };
  const r = await run('unknown');
  expect('conflictRecord' in r.baseSync).toBe(false);
});

test('HEAD unreadable after the sync → refuse to publish', async () => {
  headFixture = null;
  const r = await run('unknown');
  expect(r.ok).toBe(false);
  expect(r.error).toContain('検証済みの版と HEAD が一致しない');
  expect(r.verdict).toBe('fail');
});

const unresolved = {
  status: 'conflict_unresolved',
  changedFiles: 0,
  conflicts: ['x.ts'],
  detail: 'c',
};

test('unresolved conflict with a published head proceeds to PR', async () => {
  syncFixture = { ...unresolved };
  publishedHead = A;

  const r = await run('pass');

  expect(r).toMatchObject({ ok: true, verdict: 'pass', headRevision: A, reverified: false });
  expect(r.error).toBeUndefined();
  expect(r.baseSync.conflictRecord?.files.map((f) => f.path)).toEqual(['x.ts']);
  expect(notified).toEqual(['base_sync_conflict_unresolved']);
  expect(messages[0]).toContain('x.ts');
  expect(messages[0]).toContain('PRを作成して競合解消に回します');
});

test('dirty tree still withholds the pr-only path', async () => {
  syncFixture = { ...unresolved };
  publishedHead = A;
  dirtyQueue = [[], ['UU x.ts']];

  const r = await run('pass');

  expect(r.ok).toBe(false);
  expect(r.verdict).toBe('fail');
  // A merge left behind must not be announced as "a PR will be created".
  expect(r.error).toContain('マージ競合');
  expect(messages[0]).toContain('PRは作成していません');
});

test('a re-verification failure never takes the pr-only path', async () => {
  syncFixture = { status: 'reverify_failed', changedFiles: 1, conflicts: [], detail: 'r' };
  publishedHead = A;

  expect((await run('pass')).ok).toBe(false);
});
