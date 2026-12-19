/**
 * screen-diff-check.test
 *
 * The screen files of a task's diff (#2056), over real git repositories: committed, uncommitted
 * and untracked changes, and every failure read as "unreadable".
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
let sessionDir: string | null = null;
let configDir: string | null = null;
let themeDir: string | null = null;
let readFails = false;
const prisma = {
  agentSession: {
    findFirst: async () => {
      if (readFails) throw new Error('read failed');
      return sessionDir ? { worktreePath: sessionDir } : null;
    },
  },
  agentExecutionConfig: {
    findUnique: async () => (configDir ? { workingDirectory: configDir } : null),
  },
  task: {
    findUnique: async () => ({ theme: { workingDirectory: themeDir, defaultBranch: 'main' } }),
  },
};
mock.module('../../../config', () => ({ prisma, createLogger: () => logger }));
mock.module('../../../config/database', () => ({ prisma }));
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

const { checkScreenDiff } = await import('./screen-diff-check');

const dirs: string[] = [];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    stdio: 'pipe',
  });
const write = (root: string, file: string, body = 'x') => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), body);
};
function repo(branch = 'main') {
  const dir = mkdtempSync(join(tmpdir(), 'screen-diff-'));
  dirs.push(dir);
  git(dir, 'init', '-q', '-b', branch);
  write(dir, 'src/Old.tsx');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'checkout', '-q', '-b', 'task');
  return dir;
}
const files = async () => {
  const diff = await checkScreenDiff(2056);
  return diff.kind === 'screen' ? diff.files.sort() : diff.kind;
};

beforeEach(() => {
  sessionDir = configDir = themeDir = null;
  readFails = false;
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('checkScreenDiff', () => {
  it('lists committed, uncommitted, untracked and deleted screen files', async () => {
    const dir = (sessionDir = repo());
    write(dir, 'src/Committed.tsx');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'work');
    rmSync(join(dir, 'src/Old.tsx'));
    write(dir, 'src/New.vue');
    write(dir, 'src/types.ts');
    expect(await files()).toEqual(['src/Committed.tsx', 'src/New.vue', 'src/Old.tsx']);
  });

  it('reads a non-ASCII path', async () => {
    write((sessionDir = repo()), 'src/画面 一覧.tsx');
    expect(await files()).toEqual(['src/画面 一覧.tsx']);
  });

  it('empty diff passes', async () => {
    sessionDir = repo();
    expect(await files()).toBe('none');
  });

  it('types and tests only stay quiet', async () => {
    const dir = (sessionDir = repo());
    write(dir, 'src/a.ts');
    write(dir, 'src/a.d.ts');
    write(dir, 'src/A.test.tsx');
    write(dir, 'src/__tests__/B.tsx');
    write(dir, '.wf-screens/page.html');
    expect(await files()).toBe('none');
  });

  it('follows the order: session worktree, config, task worktree, theme', async () => {
    const theme = (themeDir = repo());
    write(theme, 'src/Theme.tsx');
    expect(await files()).toEqual(['src/Theme.tsx']);
    const worktree = join(theme, '.worktrees', 'task-2056-abc');
    git(theme, 'worktree', 'add', '-q', worktree, '-b', 'wt', 'main');
    write(worktree, 'src/Worktree.tsx');
    expect(await files()).toEqual(['src/Worktree.tsx']);
    write((configDir = repo()), 'src/Config.tsx');
    expect(await files()).toEqual(['src/Config.tsx']);
    write((sessionDir = repo()), 'src/Session.tsx');
    expect(await files()).toEqual(['src/Session.tsx']);
  });

  it('passes when there is no directory to commit in', async () => {
    expect(await files()).toBe('none');
  });

  it('unreadable diff asks: not a repository, a missing directory, a failed read', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'screen-diff-plain-'));
    dirs.push(plain);
    sessionDir = plain;
    expect(await files()).toBe('unreadable');
    sessionDir = join(plain, 'gone');
    expect(await files()).toBe('unreadable');
    sessionDir = repo();
    readFails = true;
    expect(await files()).toBe('unreadable');
  });

  it('no base asks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'screen-diff-nobase-'));
    dirs.push(dir);
    git(dir, 'init', '-q', '-b', 'trunk');
    write(dir, 'src/A.tsx');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'base');
    git(dir, 'checkout', '-q', '--orphan', 'other');
    git(dir, 'commit', '-q', '-m', 'unrelated');
    git(dir, 'branch', '-q', '-D', 'trunk');
    sessionDir = dir;
    expect(await files()).toBe('unreadable');
  });
});
