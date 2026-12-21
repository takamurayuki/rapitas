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
 * Resolves a ref to a commit hash.
 *
 * @param repo - Repository directory / リポジトリ
 * @param ref - Branch or remote ref / ref
 * @throws {Error} When the ref does not exist / ref が無い場合
 */
export function resolveRef(repo: string, ref: string): string {
  return git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
}

/**
 * Reads every commit reachable from `ref` with one `git log` call.
 *
 * @param repo - Repository directory / リポジトリ
 * @param ref - Branch or remote ref / ref
 * @returns Commits, newest first / 新しい順のコミット
 */
export function loadCommits(repo: string, ref: string): GitCommit[] {
  const out = git(repo, ['log', ref, '--format=%x1e%H%x1f%P%x1f%ct%x1f%s%x1f%b']);
  return out
    .split('\x1e')
    .filter((rec) => rec.trim() !== '')
    .map((rec) => {
      const [hash, parents, time, subject, ...rest] = rec.split('\x1f');
      return {
        hash: hash.trim(),
        parents: parents.trim() === '' ? [] : parents.trim().split(' '),
        time: Number(time),
        subject: subject.replace(/\r/g, ''),
        body: rest.join('\x1f').replace(/\r/g, ''),
      };
    });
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
