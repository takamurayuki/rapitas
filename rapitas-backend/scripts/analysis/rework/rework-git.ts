/**
 * rework-git
 *
 * Read-only git access for the rework report. Never fetches, commits or
 * writes; every failure throws so no partial number is printed.
 */
import { spawnSync } from 'node:child_process';
import type { GitCommit } from './rework-types';

// The well-known hash of git's empty tree, used to diff a root commit.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function git(repo: string, args: string[]): string {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: repo,
    encoding: 'utf8',
    shell: false,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error) throw new Error(`git failed to start: ${r.error.message}`);
  if (r.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${(r.stderr || '').trim() || `exit ${r.status}`}`);
  }
  return r.stdout;
}

/**
 * Reads every commit reachable from `ref` with one `git log` call.
 *
 * @param repo - Repository directory / リポジトリ
 * @param ref - Branch or remote ref / ref
 * @returns Commits, newest first / 新しい順のコミット
 */
export function loadCommits(repo: string, ref: string): GitCommit[] {
  // NOTE: Fields end with NUL, which a commit message can never contain; a
  // text separator such as U+001E can appear in a body and shift every field.
  const fields = git(repo, ['log', ref, '--format=%H%x00%P%x00%ct%x00%s%x00%b%x00']).split('\0');
  const commits: GitCommit[] = [];
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const [hash, parents, time, subject, body] = fields.slice(i, i + 5);
    commits.push({
      hash: hash.trim(),
      parents: parents.trim() === '' ? [] : parents.trim().split(' '),
      time: Number(time),
      subject: subject.replace(/\r/g, ''),
      body: body.replace(/\r/g, ''),
    });
  }
  return commits;
}

/**
 * Lists the paths a commit changed against its first parent; a rename yields both paths.
 *
 * @param repo - Repository directory / リポジトリ
 * @param commit - Commit to inspect / 対象コミット
 */
export function changedFiles(repo: string, commit: GitCommit): string[] {
  const from = commit.parents[0] ?? EMPTY_TREE;
  const out = git(repo, ['diff-tree', '-r', '-M', '--name-status', '-z', from, commit.hash]);
  const parts = out.split('\0').filter((p) => p !== '');
  const files: string[] = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i];
    const width = status.startsWith('R') || status.startsWith('C') ? 2 : 1;
    files.push(...parts.slice(i + 1, i + 1 + width));
    i += 1 + width;
  }
  return files;
}
