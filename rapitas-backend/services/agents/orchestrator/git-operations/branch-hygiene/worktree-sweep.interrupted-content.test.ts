/**
 * worktree-sweep.interrupted-content.test
 *
 * Against real git: an interrupted `worktree add` that had already written part of
 * its files is removed, and one holding anything beyond its commit is kept. The 21
 * real leftovers (task 2093) all had written files, which the first fix took for work.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sweepIdleWorktrees } from './worktree-sweep';

setDefaultTimeout(120_000);

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

let root: string;
let repo: string;
let dir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-interrupted-')));
  repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'develop', origin);
  git(root, 'clone', '-q', origin, repo);
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'switch', '-q', '-c', 'develop');
  mkdirSync(join(repo, 'src'));
  for (const name of ['a.txt', 'src/b.txt', 'src/c.txt']) writeFileSync(join(repo, name), 'body\n');
  writeFileSync(join(repo, '.gitignore'), '.worktrees/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', '-u', 'origin', 'develop');
  dir = join(repo, '.worktrees', 'triage-a');
  // What an add killed mid-checkout leaves: files on disk, no index, still locked.
  git(repo, 'worktree', 'add', '-q', '--no-checkout', '--detach', dir, 'origin/develop');
  git(repo, 'worktree', 'lock', '--reason', 'initializing', dir);
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'a.txt'), 'body\n');
  writeFileSync(join(dir, 'src', 'b.txt'), 'body\n');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const sweep = () =>
  sweepIdleWorktrees(repo, {
    lookupPrs: () => Promise.resolve([]),
    now: Date.now() + 25 * 60 * 60 * 1000,
  });

test.each<[string, () => void]>([
  ['the files written so far match the commit', () => {}],
  [
    'the last file was created but not written yet',
    () => writeFileSync(join(dir, 'src', 'c.txt'), ''),
  ],
])('removes it when %s', async (_name, arrange) => {
  arrange();
  const result = await sweep();
  expect(result.removed).toEqual([dir.replace(/\\/g, '/')]);
  expect(existsSync(dir)).toBe(false);
});

test.each<[string, () => void]>([
  ['a file the commit does not have', () => writeFileSync(join(dir, 'src', 'note.txt'), 'mine\n')],
  ['an empty file the commit does not have', () => writeFileSync(join(dir, 'new.txt'), '')],
  ['a changed file', () => writeFileSync(join(dir, 'a.txt'), 'edited\n')],
])('keeps it when it holds %s', async (_name, arrange) => {
  arrange();
  const result = await sweep();
  expect(result.removed).toEqual([]);
  expect(result.kept).toContainEqual({ path: dir.replace(/\\/g, '/'), reason: 'dirty' });
  expect(existsSync(dir)).toBe(true);
});
