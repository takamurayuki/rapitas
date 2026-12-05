/**
 * ci-repair-round / head-unchanged.fixture
 *
 * Temporary git repositories for the head-unchanged tests: one committed
 * branch, plus helpers to dirty it, commit ahead of the PR head or switch
 * branch. Not a test file itself; it never touches the real repository.
 */
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const created: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** A temporary repository checked out on `branch` with one commit. */
export interface TempRepo {
  dir: string;
  /** SHA of the single commit (the PR head in the tests). */
  sha: string;
}

/**
 * Create a repository on `branch` with one commit.
 *
 * @param branch - Branch to create and check out / 作るブランチ
 * @returns Directory and commit SHA / 場所とコミット
 */
export function makeRepo(branch: string): TempRepo {
  const dir = mkdtempSync(join(tmpdir(), 'head-unchanged-'));
  created.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'checkout', '-q', '-b', branch);
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'init');
  return { dir, sha: git(dir, 'rev-parse', 'HEAD') };
}

/**
 * Clone a repository so the copy has the same HEAD SHA and branch.
 *
 * @param src - Repository to clone / 元のリポジトリ
 * @returns The clone's directory / 複製の場所
 */
export function cloneRepo(src: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'head-unchanged-clone-'));
  created.push(dir);
  git(dir, 'clone', '-q', src, '.');
  return dir;
}

/** Leave one uncommitted file in the repository. */
export function dirty(dir: string): void {
  writeFileSync(join(dir, 'dirty.txt'), 'x\n');
}

/**
 * Commit one more change locally (never pushed).
 *
 * @param dir - Repository / リポジトリ
 * @returns The new HEAD SHA / 新しい HEAD
 */
export function commitAhead(dir: string): string {
  writeFileSync(join(dir, 'b.txt'), 'b\n');
  git(dir, 'add', 'b.txt');
  git(dir, 'commit', '-q', '-m', 'local only');
  return git(dir, 'rev-parse', 'HEAD');
}

/** Check out another branch at the same commit. */
export function switchBranch(dir: string, branch: string): void {
  git(dir, 'checkout', '-q', '-b', branch);
}

/** Remove every repository created by this fixture. */
export function cleanupRepos(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
}
