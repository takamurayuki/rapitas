/**
 * conflict.local-merge.test
 *
 * Task 2315: a PR that only GitHub calls conflicting (`merge=union` files) is merged locally and
 * pushed by handleMergeConflict instead of filing a resolution task. Runs against REAL git (a bare
 * remote plus clones in a temp directory); GitHub's verdict, task filing and the DB are fake.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

interface Row {
  taskId: number;
  cause: string;
  metadata: string;
  createdAt: Date;
}
let rows: Row[] = [];
let activeConflictTask: { id: number } | null = null;
let failRecordRead = false;
let headBranch = 'feature/x';
let ghState = 'DIRTY';
let filedCount = 0;

const fakePrisma = {
  workflowTransition: {
    count: async ({ where }: { where: { cause: string } }) =>
      rows.filter((r) => r.cause === where.cause).length,
    findMany: async ({ where }: { where: { cause: string } }) => {
      if (failRecordRead) throw new Error('db down');
      return rows.filter((r) => r.cause === where.cause);
    },
    findFirst: async ({ where }: { where: { NOT?: { cause: { in: string[] } } } }) =>
      [...rows]
        .filter((r) => !where.NOT?.cause.in.includes(r.cause))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null,
    create: async ({ data }: { data: Omit<Row, 'createdAt'> }) => {
      rows.push({ ...data, createdAt: new Date() });
      return data;
    },
  },
  gitHubPullRequest: {
    findFirst: async () => ({ title: 't', headBranch, baseBranch: 'develop' }),
  },
  task: {
    findUnique: async () => ({ themeId: 7, status: 'in-progress', workflowStatus: 'verify_done' }),
    findFirst: async () => activeConflictTask,
  },
};

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../config/database', () => ({ prisma: fakePrisma }));
mock.module('../auto-merge-checks', () => ({ readMergeState: async () => ghState }));
mock.module('../auto-merge-exhaustion', () => ({ markExhausted: async () => {} }));
mock.module('../auto-merge-notify', () => ({ notify: async () => {} }));
mock.module('../../github/conflict-task', () => ({
  fileConflictResolutionTask: async () => {
    filedCount += 1;
    return { created: true, taskId: 4242 };
  },
}));

const gitExec = await import('../../github/git-exec');
const realRunGit = gitExec.runGitCommand;
let gitCalls: string[][] = [];
let beforePush: (() => void) | null = null;
mock.module('../../github/git-exec', () => ({
  ...gitExec,
  runGitCommand: async (...params: Parameters<typeof realRunGit>) => {
    gitCalls.push(params[0]);
    if (params[0].includes('push')) beforePush?.();
    return realRunGit(...params);
  },
}));

const { handleMergeConflict } = await import('./conflict');
const { readTaskAwaitingCi } = await import('../awaiting-ci-lookup');
const { ciLine } = await import('../../assistant/status/status-sections');

const CAUSE = 'auto_merge_conflict_local_merged';
const TIMEOUT = 60_000;
let root = '';
let remote = '';
let clone = '';
let writer = '';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function commit(repo: string, file: string, content: string): void {
  writeFileSync(join(repo, file), content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', `edit ${file}`);
}

function configure(repo: string): void {
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'commit.gpgsign', 'false');
}

const remoteSha = (branch: string) => git(remote, 'rev-parse', `refs/heads/${branch}`);
const remoteFile = (branch: string, file: string) => git(remote, 'show', `${branch}:${file}`);

/** Build remote + clones with a head branch and a base that have diverged as described. */
function scenario(headFiles: [string, string][], baseFiles: [string, string][]): void {
  git(root, 'init', '--bare', '-b', 'develop', remote);
  git(root, 'clone', remote, clone);
  configure(clone);
  git(clone, 'checkout', '-B', 'develop');
  writeFileSync(join(clone, '.gitattributes'), 'list.txt merge=union\n');
  writeFileSync(join(clone, 'a.ts'), 'export const a = 0;\n');
  commit(clone, 'list.txt', 'first\n');
  git(clone, 'push', 'origin', 'develop');
  git(clone, 'checkout', '-b', 'feature/x');
  for (const [file, content] of headFiles) commit(clone, file, content);
  git(clone, 'push', 'origin', 'feature/x');
  git(clone, 'checkout', 'develop');
  for (const [file, content] of baseFiles) commit(clone, file, content);
  git(clone, 'push', 'origin', 'develop');
  // autocrlf must be off before the first checkout: a CRLF checkout under a global
  // autocrlf=true reads as locally modified once the setting is turned off.
  git(root, 'clone', '-c', 'core.autocrlf=false', remote, writer);
  configure(writer);
  git(writer, 'checkout', 'feature/x');

  // Hooks that always fail: the local merge must not run them.
  const hooks = join(root, 'hooks');
  mkdirSync(hooks);
  for (const name of ['pre-push', 'pre-merge-commit']) {
    writeFileSync(join(hooks, name), '#!/bin/sh\nexit 1\n');
    chmodSync(join(hooks, name), 0o755);
  }
  git(clone, 'config', 'core.hooksPath', hooks);
}

const unionOnly = () =>
  scenario([['list.txt', 'first\nfrom-head\n']], [['list.txt', 'first\nfrom-base\n']]);

async function run(): Promise<boolean> {
  const candidate = {
    taskId: 1,
    prNumber: 9,
    integrationId: 1,
    cwd: clone,
    baseBranch: 'develop',
    taskTitle: 't',
  } as never;
  return handleMergeConflict(candidate, 'not mergeable', async (taskId, cause) => {
    rows.push({ taskId, cause, metadata: '{}', createdAt: new Date() });
  });
}

const record = (cause: string, metadata: object = {}, createdAt = new Date()) =>
  rows.push({ taskId: 1, cause, metadata: JSON.stringify(metadata), createdAt });
const localMerged = () => rows.filter((r) => r.cause === CAUSE);
const called = (sub: string) => gitCalls.some((args) => args.includes(sub));

function expectNoLeftoverWorktree(): void {
  const listed = git(clone, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '));
  expect(listed).toHaveLength(1);
  for (const args of gitCalls.filter((a) => a[0] === 'worktree' && a[1] === 'add')) {
    expect(existsSync(dirname(args[3]))).toBe(false);
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rapitas-local-merge-test-'));
  remote = join(root, 'remote.git');
  clone = join(root, 'clone');
  writer = join(root, 'writer');
  rows = [];
  gitCalls = [];
  beforePush = null;
  activeConflictTask = null;
  failRecordRead = false;
  headBranch = 'feature/x';
  ghState = 'DIRTY';
  filedCount = 0;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('handleMergeConflict local base merge', () => {
  test(
    'scene 1: union-only overlap is merged locally and pushed',
    async () => {
      unionOnly();
      const before = remoteSha('feature/x');

      expect(await run()).toBe(true);

      expect(filedCount).toBe(0);
      const pushed = remoteSha('feature/x');
      expect(pushed).not.toBe(before);
      expect(git(remote, 'rev-list', '--parents', '-n', '1', pushed).split(' ')).toHaveLength(3);
      expect(remoteFile('feature/x', 'list.txt')).toContain('from-head');
      expect(remoteFile('feature/x', 'list.txt')).toContain('from-base');
      expect(localMerged()).toHaveLength(1);
      expect(JSON.parse(localMerged()[0].metadata)).toMatchObject({ prNumber: 9, headSha: pushed });
      expectNoLeftoverWorktree();
    },
    TIMEOUT,
  );

  test(
    'scene 2: real conflict files a task',
    async () => {
      scenario([['a.ts', 'export const a = 1;\n']], [['a.ts', 'export const a = 2;\n']]);
      const before = remoteSha('feature/x');

      expect(await run()).toBe(true);

      expect(called('merge')).toBe(true);
      expect(called('push')).toBe(false);
      expect(remoteSha('feature/x')).toBe(before);
      expect(filedCount).toBe(1);
      expect(localMerged()).toHaveLength(0);
      expectNoLeftoverWorktree();
    },
    TIMEOUT,
  );

  test(
    'scene 3: rejected push files a task',
    async () => {
      unionOnly();
      let advanced = '';
      beforePush = () => {
        commit(writer, 'other.txt', 'someone else\n');
        git(writer, 'push', 'origin', 'feature/x');
        advanced = remoteSha('feature/x');
      };

      expect(await run()).toBe(true);

      expect(called('push')).toBe(true);
      expect(remoteSha('feature/x')).toBe(advanced);
      expect(filedCount).toBe(1);
      expect(localMerged()).toHaveLength(0);
      expectNoLeftoverWorktree();
    },
    TIMEOUT,
  );

  test(
    'scene 4: recorded head is not merged again',
    async () => {
      unionOnly();
      const head = remoteSha('feature/x');
      record(CAUSE, { prNumber: 9, headSha: head });

      expect(await run()).toBe(true);

      expect(called('merge')).toBe(false);
      expect(remoteSha('feature/x')).toBe(head);
      expect(filedCount).toBe(1);
      expectNoLeftoverWorktree();
    },
    TIMEOUT,
  );

  test(
    'a record for an older head does not block',
    async () => {
      unionOnly();
      record(CAUSE, { prNumber: 9, headSha: '0'.repeat(40) });

      expect(await run()).toBe(true);

      expect(filedCount).toBe(0);
      expect(localMerged()).toHaveLength(2);
    },
    TIMEOUT,
  );

  test('scene 5: non-DIRTY never calls git', async () => {
    ghState = 'CLEAN';
    expect(await run()).toBe(false);
    expect(gitCalls).toHaveLength(0);
    expect(filedCount).toBe(0);
  });

  test(
    'scene 6: fetch failure files a task',
    async () => {
      unionOnly();
      git(clone, 'remote', 'set-url', 'origin', join(root, 'missing.git'));

      expect(await run()).toBe(true);

      expect(called('fetch')).toBe(true);
      expect(filedCount).toBe(1);
      expect(localMerged()).toHaveLength(0);
      expectNoLeftoverWorktree();
    },
    TIMEOUT,
  );

  test(
    'already up to date is not treated as resolved',
    async () => {
      scenario([['other.txt', 'head only\n']], []);

      expect(await run()).toBe(true);

      expect(called('merge')).toBe(true);
      expect(called('push')).toBe(false);
      expect(filedCount).toBe(1);
      expect(localMerged()).toHaveLength(0);
      expectNoLeftoverWorktree();
    },
    TIMEOUT,
  );

  test('retry cap reached does not call git', async () => {
    record('auto_merge_conflict_filed');
    record('auto_merge_conflict_filed');
    expect(await run()).toBe(true);
    expect(gitCalls).toHaveLength(0);
    expect(filedCount).toBe(0);
  });

  test('active conflict task skips the local merge', async () => {
    activeConflictTask = { id: 4242 };
    expect(await run()).toBe(true);
    expect(gitCalls).toHaveLength(0);
    expect(filedCount).toBe(1);
  });

  test('record read failure files a task without git', async () => {
    failRecordRead = true;
    expect(await run()).toBe(true);
    expect(gitCalls).toHaveLength(0);
    expect(filedCount).toBe(1);
  });

  test('a base-like head branch is never pushed', async () => {
    headBranch = 'develop';
    expect(await run()).toBe(true);
    expect(gitCalls).toHaveLength(0);
    expect(filedCount).toBe(1);
  });

  test(
    'the local-merge record keeps CI wait and reads as success',
    async () => {
      unionOnly();
      record('verify_awaiting_required_merge', {}, new Date(Date.now() - 60_000));

      expect(await run()).toBe(true);

      expect(localMerged()).toHaveLength(1);
      expect(await readTaskAwaitingCi(1, fakePrisma as never)).toBe(true);
      const line = ciLine(localMerged()[0] as never);
      expect(line).toContain('競合を手元で合わせて push 済み');
      expect(line).not.toContain('マージ失敗');
    },
    TIMEOUT,
  );
});
