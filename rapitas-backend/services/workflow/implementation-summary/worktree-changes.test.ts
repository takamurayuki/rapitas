/**
 * worktree-changes.test
 *
 * Runs against throw-away git repositories: the counts must match what is
 * really in the working tree, committed or not.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseNotFoundError, readWorktreeChanges, type GitRunner } from './worktree-changes';
import { runGitCommand } from '../../github/git-exec';

let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
const write = (name: string, content: string | Buffer) => writeFileSync(join(repo, name), content);

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'impl-summary-'));
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  git('checkout', '-q', '-b', 'develop');
  write('keep.txt', 'a\nb\nc\n');
  write('gone.txt', 'x\ny\n');
  write('old-name.txt', 'one\ntwo\n');
  write('staged.txt', 's\n');
  git('add', '.');
  git('commit', '-q', '-m', 'initial');
  git('checkout', '-q', '-b', 'feature/task');
}, 30_000);

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('readWorktreeChanges', () => {
  test('reports committed, staged, unstaged and untracked changes with line counts', async () => {
    write('committed.txt', '1\n2\n3\n');
    git('add', 'committed.txt');
    git('commit', '-q', '-m', 'add committed file');
    write('staged.txt', 's\nt\nu\n');
    git('add', 'staged.txt');
    write('keep.txt', 'a\nB\nc\n');
    unlinkSync(join(repo, 'gone.txt'));
    git('mv', 'old-name.txt', 'new-name.txt');
    write('日本語 ファイル.txt', 'あ\nい');
    write('blob.bin', Buffer.from([0, 1, 2, 0]));
    write('empty.txt', '');
    write('.wf-report.md', 'transport\n');

    const result = await readWorktreeChanges(repo, {});
    const byPath = Object.fromEntries(result.files.map((f) => [f.path, f]));

    expect(byPath['committed.txt']).toMatchObject({ status: 'added', additions: 3, deletions: 0 });
    expect(byPath['staged.txt']).toMatchObject({ status: 'modified', additions: 2, deletions: 0 });
    expect(byPath['keep.txt']).toMatchObject({ status: 'modified', additions: 1, deletions: 1 });
    expect(byPath['gone.txt']).toMatchObject({ status: 'deleted', additions: 0, deletions: 2 });
    expect(byPath['old-name.txt']).toMatchObject({ status: 'deleted', deletions: 2 });
    expect(byPath['new-name.txt']).toMatchObject({ status: 'added', additions: 2 });
    expect(byPath['日本語 ファイル.txt']).toMatchObject({ status: 'added', additions: 2 });
    expect(byPath['blob.bin']).toMatchObject({ additions: null, deletions: null });
    expect(byPath['empty.txt']).toMatchObject({ additions: 0 });
    expect(byPath['.wf-report.md']).toBeUndefined();
    expect(new Set(result.files.map((f) => f.path)).size).toBe(result.files.length);

    expect(result.commits.map((c) => c.subject)).toEqual(['add committed file']);
    expect(result.commits[0].sha).toMatch(/^[0-9a-f]{40}$/);
    expect(result.branch).toBe('feature/task');
    expect(result.head).toBe(result.commits[0].sha);
  }, 30_000);

  test('leaves the line count out for untracked files over 1MB and past the 500th', async () => {
    write('big.txt', 'x\n'.repeat(600_000));
    for (let i = 0; i < 501; i++) write(`n${String(i).padStart(4, '0')}.txt`, 'x\n');

    const result = await readWorktreeChanges(repo, {});
    const byPath = Object.fromEntries(result.files.map((f) => [f.path, f]));

    expect(byPath['big.txt'].additions).toBeNull();
    expect(byPath['n0000.txt'].additions).toBe(1);
    expect(byPath['n0500.txt'].additions).toBeNull();
  }, 60_000);

  test('returns an empty list, not an error, when nothing changed', async () => {
    const result = await readWorktreeChanges(repo, {});
    expect(result.files).toEqual([]);
    expect(result.commits).toEqual([]);
  }, 30_000);

  test('prefers the given base branch over the develop guess', async () => {
    write('on-base.txt', 'b\n');
    git('add', 'on-base.txt');
    git('commit', '-q', '-m', 'base work');
    git('branch', 'release');
    write('mine.txt', 'm\n');
    git('add', 'mine.txt');
    git('commit', '-q', '-m', 'my work');

    const result = await readWorktreeChanges(repo, { preferredBaseBranch: 'release' });

    expect(result.files.map((f) => f.path)).toEqual(['mine.txt']);
  }, 30_000);

  test('throws BaseNotFoundError instead of showing only uncommitted work', async () => {
    git('branch', '-m', 'develop', 'unrelated-name');
    write('keep.txt', 'changed\n');

    await expect(readWorktreeChanges(repo, {})).rejects.toBeInstanceOf(BaseNotFoundError);
  }, 30_000);

  test('passes a timeout to every git call', async () => {
    const timeouts: (number | undefined)[] = [];
    const spy: GitRunner = (args, cwd, opts) => {
      timeouts.push(opts.timeoutMs);
      return runGitCommand(args, cwd, opts);
    };

    await readWorktreeChanges(repo, { git: spy });

    expect(timeouts.length).toBeGreaterThan(5);
    expect(timeouts.every((t) => t === 5_000)).toBe(true);
  }, 30_000);

  test('rejects when the diff fails or times out rather than reporting no change', async () => {
    const failing: GitRunner = (args, cwd, opts) =>
      args.includes('diff')
        ? Promise.reject(new Error('timed out'))
        : runGitCommand(args, cwd, opts);

    await expect(readWorktreeChanges(repo, { git: failing })).rejects.toThrow('timed out');
  }, 30_000);
});
