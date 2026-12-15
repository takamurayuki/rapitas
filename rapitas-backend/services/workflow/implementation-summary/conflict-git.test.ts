/**
 * conflict-git.test
 *
 * Runs the real git in a temporary repository: the remerge diff of a hand
 * resolved merge must name only the resolved file.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hasCommitObject,
  parsePatchFiles,
  readCommitPatchFiles,
  readPullRequestCommitsWithDates,
} from './conflict-git';

let repo = '';
let merge = '';
let plain = '';

const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();

function commit(files: Record<string, string>, message: string): string {
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
  git('add', '-A');
  git('commit', '-m', message);
  return git('rev-parse', 'HEAD');
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'conflict-git-'));
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  // A user setting that changes the headers must not change what is read.
  git('config', 'diff.noprefix', 'true');
  commit({ 'shared file.txt': 'base\n' }, 'base');
  git('checkout', '-b', 'topic');
  plain = commit({ 'shared file.txt': 'topic\n' }, 'topic');
  git('checkout', 'main');
  commit({ 'shared file.txt': 'main\n', 'base-only.txt': 'from base\n' }, 'main');
  git('checkout', 'topic');
  expect(() => git('merge', 'main')).toThrow();
  merge = commit({ 'shared file.txt': 'resolved\n' }, 'resolve');
});

afterAll(() => {
  if (repo) rmSync(repo, { recursive: true, force: true });
});

describe('readCommitPatchFiles (real git)', () => {
  test('a hand resolved merge names only the resolved file', async () => {
    const files = await readCommitPatchFiles(repo, merge, true);
    expect(files.map((f) => f.path)).toEqual(['shared file.txt']);
    expect(files[0]?.status).toBe('modified');
    expect(files[0]?.additions).toBe(1);
    expect(files[0]?.deletions).toBeGreaterThan(0);
  });

  test('an ordinary commit is read as its own diff', async () => {
    expect(await readCommitPatchFiles(repo, plain, false)).toEqual([
      { path: 'shared file.txt', status: 'modified', additions: 1, deletions: 1 },
    ]);
  });

  test('tells a missing object from a present one', async () => {
    expect(await hasCommitObject(repo, merge)).toBe(true);
    expect(await hasCommitObject(repo, '0'.repeat(40))).toBe(false);
  });

  test('a directory that cannot be used is a failure, not a missing object', async () => {
    await expect(hasCommitObject(join(repo, 'nope'), merge)).rejects.toThrow();
  });
});

describe('parsePatchFiles', () => {
  test('reads added, deleted, renamed, binary and remerge-conflict entries', () => {
    const patch = [
      'diff --git a/new.ts b/new.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/new.ts',
      '@@ -0,0 +1,2 @@',
      '+one',
      '+++two',
      'diff --git a/gone.ts b/gone.ts',
      'remerge CONFLICT (modify/delete): gone.ts deleted in HEAD',
      'deleted file mode 100644',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '---old',
      'diff --git a/old name.ts b/new name.ts',
      'similarity index 100%',
      'rename from old name.ts',
      'rename to new name.ts',
      'diff --git a/logo.png b/logo.png',
      'Binary files a/logo.png and b/logo.png differ',
      'diff --git a/kept.ts b/kept.ts',
      'remerge CONFLICT (content): Merge conflict in kept.ts',
    ].join('\n');

    expect(parsePatchFiles(patch)).toEqual([
      { path: 'new.ts', status: 'added', additions: 2, deletions: 0 },
      { path: 'gone.ts', status: 'deleted', additions: 0, deletions: 1 },
      { path: 'new name.ts', status: 'renamed', additions: 0, deletions: 0 },
      { path: 'logo.png', status: 'modified', additions: null, deletions: null },
      { path: 'kept.ts', status: 'modified', additions: 0, deletions: 0 },
    ]);
  });

  test('empty output has no files', () => {
    expect(parsePatchFiles('\n')).toEqual([]);
  });
});

describe('readPullRequestCommitsWithDates', () => {
  const pr = { number: 7, url: 'u', state: 'open', headBranch: 'b', repo: 'o/r' };

  test('reads sha, subject, committer date and whether it is a merge', async () => {
    let args: string[] = [];
    const commits = await readPullRequestCommitsWithDates(pr, async (a) => {
      args = a;
      return [
        '{"sha":"a1","parents":["p"],"date":"2026-12-03T11:00:00Z","subject":"fix"}',
        '{"sha":"b2","parents":["p","q"],"date":"2026-12-03T11:05:00Z","subject":"merge"}',
        '',
      ].join('\n');
    });
    expect(args).toContain('repos/o/r/pulls/7/commits?per_page=100');
    expect(commits).toEqual([
      { sha: 'a1', subject: 'fix', committedAt: '2026-12-03T11:00:00Z', isMerge: false },
      { sha: 'b2', subject: 'merge', committedAt: '2026-12-03T11:05:00Z', isMerge: true },
    ]);
  });

  test('refuses an unknown repository', async () => {
    await expect(
      readPullRequestCommitsWithDates({ ...pr, repo: null }, async () => ''),
    ).rejects.toThrow();
  });
});
