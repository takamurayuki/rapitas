/**
 * worktree-sweep.test
 *
 * Against real git: a worktree is removed only when it sits in a managed
 * place, is not locked or owned by a task session, has been idle, has no
 * uncommitted work, and its commits are preserved on the remote. Links
 * inside it (node_modules junctions into the main checkout) are unlinked,
 * never followed — the target must survive.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  sweepIdleWorktrees,
  type WorktreeSweepDeps,
  type WorktreeSweepResult,
} from './worktree-sweep';
import { hasUncommittedWork, isInterruptedInitLock, parseWorktrees } from './stale-init-lock';
import { linkNodeModules } from '../worktree/node-modules-link';
import { detachLinksSafely } from '../worktree/node-modules-root-entries';
import type { PullRequestHead } from '../../../../github/pr-head-lookup';

setDefaultTimeout(120_000);

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

let root: string;
let origin: string;
let repo: string;
let outsideTarget: string;
let ratchetDir: string;
let prs: Map<string, PullRequestHead[]>;
const HOUR = 60 * 60 * 1000;
/** Two hours from now: every fresh worktree has been idle for longer than HOUR. */
const LATER = () => Date.now() + 2 * HOUR;

const lookupPrs = (_dir: string, branch: string) => Promise.resolve(prs.get(branch) ?? []);

/** A worktree on a new branch from develop with one commit. */
function worktreeWithCommit(rel: string, branch: string): string {
  const dir = join(repo, rel);
  git(repo, 'worktree', 'add', '-q', '-b', branch, dir, 'develop');
  writeFileSync(join(dir, `${branch.replace(/\//g, '_')}.txt`), `${branch}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `work on ${branch}`);
  return dir;
}

/** Make a branch's commit part of origin/develop (merged on top of the current develop). */
function mergeIntoDevelop(branch: string): void {
  git(repo, 'fetch', '-q', 'origin');
  git(repo, 'switch', '-q', '--detach', 'origin/develop');
  git(repo, 'merge', '-q', '--no-edit', '--no-ff', branch);
  git(repo, 'push', '-q', 'origin', 'HEAD:develop');
  git(repo, 'switch', '-q', 'develop');
  git(repo, 'fetch', '-q', 'origin');
}

const registered = () =>
  git(repo, 'worktree', 'list', '--porcelain')
    .split(/\r?\n/)
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length).replace(/\\/g, '/'));
const isRegistered = (dir: string) => registered().includes(dir.replace(/\\/g, '/'));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-sweep-')));
  origin = join(root, 'origin.git');
  repo = join(root, 'repo');
  git(root, 'init', '-q', '--bare', '-b', 'develop', origin);
  git(root, 'clone', '-q', origin, repo);
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'switch', '-q', '-c', 'develop');
  writeFileSync(join(repo, 'README.md'), 'x\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n.worktrees/\n.claude/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', '-u', 'origin', 'develop');
  git(repo, 'push', '-q', 'origin', 'develop:main');
  git(repo, 'fetch', '-q', 'origin');
  outsideTarget = join(root, 'shared-node-modules');
  mkdirSync(outsideTarget);
  writeFileSync(join(outsideTarget, 'keep.txt'), 'must survive\n');
  ratchetDir = '';
  prs = new Map();
});

afterEach(() => {
  if (ratchetDir && existsSync(ratchetDir)) {
    if (!detachLinksSafely(ratchetDir)) throw new Error('一時 worktree のリンク解除に失敗');
    rmSync(ratchetDir, { recursive: true, force: true });
  }
  if (!detachLinksSafely(root)) throw new Error('テスト用ディレクトリのリンク解除に失敗');
  rmSync(root, { recursive: true, force: true });
});

describe('sweepIdleWorktrees', () => {
  test('removes an idle, clean worktree whose work is on develop, unlinking its links first', async () => {
    const dir = worktreeWithCommit('.worktrees/merged', 'feature/merged');
    symlinkSync(outsideTarget, join(dir, 'node_modules'), 'junction');
    mergeIntoDevelop('feature/merged');

    const result = await sweepIdleWorktrees(repo, { lookupPrs, now: LATER(), idleMs: HOUR });

    expect(result.removed).toEqual([dir.replace(/\\/g, '/')]);
    expect(isRegistered(dir)).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(outsideTarget, 'keep.txt'))).toBe(true);
  });

  test('spares every main node_modules entry when the worktree root is a real directory of junctions', async () => {
    const dir = worktreeWithCommit('.worktrees/pnpm12', 'feature/pnpm12');
    mergeIntoDevelop('feature/pnpm12');
    const main = join(root, 'main-tree');
    mkdirSync(join(main, 'node_modules', '.pnpm', 'pkg'), { recursive: true });
    mkdirSync(join(main, 'node_modules', '@types', 'node'), { recursive: true });
    writeFileSync(join(main, 'node_modules', '.pnpm', 'pkg', 'index.js'), 'p');
    writeFileSync(join(main, 'node_modules', '@types', 'node', 'index.d.ts'), 't');
    writeFileSync(join(main, 'node_modules', '.modules.yaml'), 'layoutVersion: 5\n');
    expect(linkNodeModules(main, dir)).toEqual(['']);

    const result = await sweepIdleWorktrees(repo, { lookupPrs, now: LATER(), idleMs: HOUR });

    expect(result.removed).toEqual([dir.replace(/\\/g, '/')]);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(main, 'node_modules', '.pnpm', 'pkg', 'index.js'))).toBe(true);
    expect(existsSync(join(main, 'node_modules', '@types', 'node', 'index.d.ts'))).toBe(true);
    expect(existsSync(join(main, 'node_modules', '.modules.yaml'))).toBe(true);
  });

  test('spares main node_modules and packages/core when the worktree holds a workspace link', async () => {
    const dir = worktreeWithCommit('.worktrees/workspace', 'feature/workspace');
    mergeIntoDevelop('feature/workspace');
    const main = join(root, 'main-tree');
    const mainNm = join(main, 'apps', 'server', 'node_modules');
    mkdirSync(join(main, 'packages', 'core'), { recursive: true });
    writeFileSync(join(main, 'packages', 'core', 'index.ts'), 'main core');
    mkdirSync(join(mainNm, 'zod'), { recursive: true });
    writeFileSync(join(mainNm, 'zod', 'index.js'), 'z');
    mkdirSync(join(mainNm, '@scope'), { recursive: true });
    try {
      symlinkSync('../../../../packages/core', join(mainNm, '@scope', 'core'), 'dir');
    } catch {
      // Windows without symlink privilege: a junction resolves to the same place.
      symlinkSync(join(main, 'packages', 'core'), join(mainNm, '@scope', 'core'), 'junction');
    }
    mkdirSync(join(dir, 'packages', 'core'), { recursive: true });
    expect(linkNodeModules(main, dir)).toEqual(['apps/server']);

    const result = await sweepIdleWorktrees(repo, { lookupPrs, now: LATER(), idleMs: HOUR });

    expect(result.removed).toEqual([dir.replace(/\\/g, '/')]);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(main, 'packages', 'core', 'index.ts'))).toBe(true);
    expect(existsSync(join(mainNm, 'zod', 'index.js'))).toBe(true);
    expect(existsSync(join(mainNm, '@scope', 'core', 'index.ts'))).toBe(true);
  });

  test('keeps a worktree with uncommitted work', async () => {
    const dir = worktreeWithCommit('.worktrees/dirty', 'feature/dirty');
    mergeIntoDevelop('feature/dirty');
    writeFileSync(join(dir, 'unsaved.txt'), 'not committed\n');

    const result = await sweepIdleWorktrees(repo, { lookupPrs, now: LATER(), idleMs: HOUR });

    expect(result.removed).toEqual([]);
    expect(result.kept).toContainEqual({ path: dir.replace(/\\/g, '/'), reason: 'dirty' });
  });

  test.each(['managed', 'unmarked'])(
    '%s な依存ルートの深いリンクを git 削除とフォールバックより先に解除する',
    async (kind) => {
      const dir = worktreeWithCommit('.worktrees/deep-links', 'feature/deep-links');
      mergeIntoDevelop('feature/deep-links');
      const modules = join(dir, 'node_modules');
      if (kind === 'managed') {
        const main = join(root, 'main-tree');
        mkdirSync(join(main, 'node_modules', '.pnpm'), { recursive: true });
        writeFileSync(join(main, 'node_modules', '.modules.yaml'), 'layoutVersion: 5\n');
        expect(linkNodeModules(main, dir)).toEqual(['']);
      }
      const cache = join(modules, '.cache', 'a', 'b', 'c', 'd');
      mkdirSync(cache, { recursive: true });
      const deepLink = join(cache, 'deep-link');
      symlinkSync(outsideTarget, deepLink, 'junction');
      let linkedBeforeGit: boolean | undefined;
      const result = await sweepIdleWorktrees(repo, {
        lookupPrs,
        now: LATER(),
        idleMs: HOUR,
        git: async (args, cwd) => {
          if (args[0] === 'worktree' && args[1] === 'remove') {
            linkedBeforeGit = existsSync(deepLink);
            return { code: 1, stdout: '' };
          }
          try {
            return { code: 0, stdout: git(cwd, ...args) };
          } catch {
            return { code: 1, stdout: '' };
          }
        },
      });

      expect(linkedBeforeGit).toBe(false);
      expect(result.removed).toEqual([dir.replace(/\\/g, '/')]);
      expect(existsSync(join(outsideTarget, 'keep.txt'))).toBe(true);
    },
  );

  test('深いリンクを解除できない間は繰り返し sweep しても削除を拒否する', async () => {
    const dir = worktreeWithCommit('.worktrees/busy-links', 'feature/busy-links');
    mergeIntoDevelop('feature/busy-links');
    const main = join(root, 'main-tree');
    mkdirSync(join(main, 'node_modules', '.pnpm'), { recursive: true });
    writeFileSync(join(main, 'node_modules', '.modules.yaml'), 'layoutVersion: 5\n');
    expect(linkNodeModules(main, dir)).toEqual(['']);
    const cache = join(dir, 'node_modules', '.cache', 'a', 'b', 'c', 'd');
    mkdirSync(cache, { recursive: true });
    const deepLink = join(cache, 'deep-link');
    symlinkSync(outsideTarget, deepLink, 'junction');
    const originalUnlink = fs.unlinkSync;
    const originalRmdir = fs.rmdirSync;
    const failBusy = () => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    };
    const unlink = spyOn(fs, 'unlinkSync').mockImplementation((path) =>
      String(path) === deepLink ? failBusy() : originalUnlink(path),
    );
    const rmdir = spyOn(fs, 'rmdirSync').mockImplementation((path, options) =>
      String(path) === deepLink ? failBusy() : originalRmdir(path, options),
    );
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await sweepIdleWorktrees(repo, { lookupPrs, now: LATER(), idleMs: HOUR });
        expect(result.removed).toEqual([]);
        expect(result.kept).toContainEqual({
          path: dir.replace(/\\/g, '/'),
          reason: 'links-remaining',
        });
        expect(existsSync(join(dir, 'node_modules', '.rapitas-linked-root'))).toBe(true);
      }
      expect(existsSync(join(outsideTarget, 'keep.txt'))).toBe(true);
    } finally {
      unlink.mockRestore();
      rmdir.mockRestore();
      try {
        originalUnlink(deepLink);
      } catch {
        if (existsSync(deepLink)) originalRmdir(deepLink);
      }
    }
  });

  test('keeps a worktree whose commits exist nowhere else', async () => {
    const dir = worktreeWithCommit('.claude/worktrees/agent-x', 'feature/local-only');

    const result = await sweepIdleWorktrees(repo, { lookupPrs, now: LATER(), idleMs: HOUR });

    expect(isRegistered(dir)).toBe(true);
    expect(result.kept).toContainEqual({ path: dir.replace(/\\/g, '/'), reason: 'unpreserved' });
  });

  test('removes a worktree whose branch was squash-merged (merged PR head)', async () => {
    const dir = worktreeWithCommit('.claude/worktrees/agent-y', 'feature/squashed');
    prs.set('feature/squashed', [
      { number: 1, state: 'MERGED', headRefOid: git(dir, 'rev-parse', 'HEAD') } as PullRequestHead,
    ]);

    const result = await sweepIdleWorktrees(repo, { lookupPrs, now: LATER(), idleMs: HOUR });

    expect(result.removed).toEqual([dir.replace(/\\/g, '/')]);
  });

  test('keeps locked, task-owned, recently used and out-of-place worktrees', async () => {
    const locked = worktreeWithCommit('.worktrees/locked', 'feature/locked');
    git(repo, 'worktree', 'lock', locked);
    const task = worktreeWithCommit('.worktrees/task-12-abcd', 'feature/t12');
    const outside = worktreeWithCommit('elsewhere', 'feature/elsewhere');
    for (const b of ['feature/locked', 'feature/t12', 'feature/elsewhere']) mergeIntoDevelop(b);

    const later = await sweepIdleWorktrees(repo, { lookupPrs, now: LATER(), idleMs: HOUR });
    expect(later.removed).toEqual([]);
    const reasons = Object.fromEntries(later.kept.map((k) => [k.path, k.reason]));
    expect(reasons[locked.replace(/\\/g, '/')]).toBe('locked');
    expect(reasons[task.replace(/\\/g, '/')]).toBe('task-owned');
    expect(reasons[outside.replace(/\\/g, '/')]).toBe('outside-roots');

    git(repo, 'worktree', 'unlock', locked);
    const recent = await sweepIdleWorktrees(repo, { lookupPrs, now: Date.now(), idleMs: HOUR });
    expect(recent.kept).toContainEqual({ path: locked.replace(/\\/g, '/'), reason: 'recent' });
    expect(isRegistered(locked)).toBe(true);
  });

  test('removes a leftover ratchet worktree in the temp directory', async () => {
    ratchetDir = join(tmpdir(), `rapitas-ratchet-sweeptest-${process.pid}-${Date.now()}`);
    git(repo, 'worktree', 'add', '-q', '--detach', ratchetDir, 'origin/develop');

    const result = await sweepIdleWorktrees(repo, { lookupPrs, now: LATER(), idleMs: HOUR });

    expect(result.removed).toContain(ratchetDir.replace(/\\/g, '/'));
    expect(isRegistered(ratchetDir)).toBe(false);
  });
});

/** A worktree as an interrupted `git worktree add` leaves it: no index, still locked. */
function interrupted(
  name: string,
  { reason = 'initializing', branch }: { reason?: string | null; branch?: string } = {},
): string {
  const dir = join(repo, '.worktrees', name);
  const head = branch ? ['-b', branch] : ['--detach'];
  git(repo, 'worktree', 'add', '-q', '--no-checkout', ...head, dir, 'origin/develop');
  git(repo, 'worktree', 'lock', ...(reason ? ['--reason', reason] : []), dir);
  return dir;
}

type Git = NonNullable<WorktreeSweepDeps['git']>;
const run: Git = async (args, cwd) => {
  try {
    return { code: 0, stdout: git(cwd, ...args) };
  } catch {
    return { code: 1, stdout: '' };
  }
};

describe('sweepIdleWorktrees on an interrupted `worktree add`', () => {
  const sweep = (hours = 25, deps: WorktreeSweepDeps = {}) =>
    sweepIdleWorktrees(repo, { lookupPrs, now: Date.now() + hours * HOUR, ...deps });
  const posix = (dir: string) => dir.replace(/\\/g, '/');
  const expectKept = (result: WorktreeSweepResult, dir: string, reason: string) => {
    expect(result.removed).toEqual([]);
    expect(result.kept).toContainEqual({ path: posix(dir), reason });
    expect(isRegistered(dir)).toBe(true);
    expect(existsSync(dir)).toBe(true);
  };

  test('removes an interrupted initializing worktree and its registration', async () => {
    const dir = interrupted('triage-a');

    const result = await sweep();

    expect(result.removed).toEqual([posix(dir)]);
    expect(isRegistered(dir)).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect((await sweep()).removed).toEqual([]);
  });

  test('keeps an initializing lock touched one hour ago', async () => {
    const dir = interrupted('triage-a');
    expectKept(await sweep(1), dir, 'recent');
  });

  test('keeps an initializing lock on an unpreserved commit', async () => {
    const dir = interrupted('triage-a');
    const commit = git(dir, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'local only');
    git(dir, 'update-ref', '--no-deref', 'HEAD', commit);
    expectKept(await sweep(), dir, 'unpreserved');
  });

  test.each([
    ['keeps an initializing lock on a branch', { branch: 'feature/in-use' }],
    ['keeps a lock without a reason', { reason: null }],
    ['keeps a lock with another reason', { reason: 'claude agent' }],
  ])('%s', async (_name, options) => {
    const dir = interrupted('triage-a', options);
    expectKept(await sweep(), dir, 'locked');
  });

  test('keeps an interrupted worktree that holds an untracked file', async () => {
    const dir = interrupted('triage-a');
    writeFileSync(join(dir, 'unsaved.txt'), 'not committed\n');
    expectKept(await sweep(), dir, 'dirty');
  });

  test('removes an interrupted worktree whose status exceeds 1 MiB', async () => {
    const blob = git(repo, 'rev-parse', 'HEAD:README.md');
    const env = { ...process.env, GIT_INDEX_FILE: join(root, 'big-index') };
    const entries = Array.from(
      { length: 6000 },
      (_, i) => `100644 ${blob}\t${'f'.repeat(190)}${i}\n`,
    ).join('');
    execFileSync('git', ['update-index', '--index-info'], { cwd: repo, env, input: entries });
    const tree = execFileSync('git', ['write-tree'], { cwd: repo, env, encoding: 'utf8' }).trim();
    const commit = git(repo, 'commit-tree', tree, '-p', 'HEAD', '-m', 'many files');
    git(repo, 'push', '-q', 'origin', `${commit}:develop`);
    git(repo, 'fetch', '-q', 'origin');
    const dir = interrupted('triage-a');

    const result = await sweep();

    expect(result.removed).toEqual([posix(dir)]);
    expect(isRegistered(dir)).toBe(false);
  });

  test.each([
    ['unlocks after the fallback delete so no registration remains', false],
    ['unlocks when git deletes the directory and still fails', true],
  ])('%s', async (_name, gitDeletes) => {
    const dir = interrupted('triage-a');

    const result = await sweep(25, {
      git: async (args, cwd) => {
        if (args[1] !== 'remove') return run(args, cwd);
        if (gitDeletes) rmSync(dir, { recursive: true, force: true });
        return { code: 1, stdout: '' };
      },
    });

    expect(result.removed).toEqual([posix(dir)]);
    expect(isRegistered(dir)).toBe(false);
  });

  test('keeps the worktree when the list cannot be read again before removal', async () => {
    const dir = interrupted('triage-a');
    let lists = 0;

    const result = await sweep(25, {
      git: async (args, cwd) =>
        args[1] === 'list' && ++lists === 2 ? { code: 1, stdout: '' } : run(args, cwd),
    });

    expectKept(result, dir, 'locked');
  });

  test('does not report removed when the unlock fails', async () => {
    const dir = interrupted('triage-a');

    const result = await sweep(25, {
      git: async (args, cwd) =>
        args[1] === 'remove' || args[1] === 'unlock' ? { code: 1, stdout: '' } : run(args, cwd),
    });

    expect(result.removed).toEqual([]);
    expect(result.kept).toContainEqual({ path: posix(dir), reason: 'remove-failed' });
  });

  test('keeps a worktree whose lock reason changes before removal', async () => {
    const dir = interrupted('triage-a');
    let lists = 0;

    const result = await sweep(25, {
      git: async (args, cwd) => {
        if (args[1] === 'list' && ++lists === 2) {
          git(repo, 'worktree', 'unlock', dir);
          git(repo, 'worktree', 'lock', '--reason', 'claude agent', dir);
        }
        return run(args, cwd);
      },
    });

    expect(lists).toBe(2);
    expectKept(result, dir, 'locked');
  });
});

describe('stale-init-lock', () => {
  test('counts every status line except index-only deletions and unindexed files', () => {
    expect(hasUncommittedWork('', true)).toBe(false);
    expect(hasUncommittedWork('D  a\r\n\r\nD  b\n', true)).toBe(false);
    expect(hasUncommittedWork('D  a\n', false)).toBe(true);
    expect(hasUncommittedWork('D  a\n?? a\n', true)).toBe(false);
    expect(hasUncommittedWork('?? a\n', false)).toBe(true);
    for (const line of [' M a', ' D a', 'D x', 'M  a', 'A  a', 'R  a -> b', 'DU a']) {
      expect(hasUncommittedWork(`D  z\n${line}\n`, true)).toBe(true);
    }
  });

  test('matches only the exact initializing reason', () => {
    const interruptedFor = (lock: string) =>
      isInterruptedInitLock(parseWorktrees(`worktree /w\r\nHEAD abc\r\n${lock}\r\n`)[0]!);

    expect(interruptedFor('locked initializing')).toBe(true);
    for (const lock of [
      'locked',
      'locked Initializing',
      'locked initializing ',
      'locked 初期化中',
    ]) {
      expect(interruptedFor(lock)).toBe(false);
    }
  });
});
