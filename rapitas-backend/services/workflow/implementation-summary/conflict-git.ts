/**
 * conflict-git
 *
 * The gh and git reads behind a conflict resolution: a PR's commits with their
 * dates, and the files one commit changed. Read-only; never fetches.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { ghPath } from '../auto-merge-checks';
import type { GhRunner, PullRequestRef } from './pull-request-source';
import type { ChangedFile } from './worktree-changes';

const execFileAsync = promisify(execFile);

const TIMEOUT_MS = 10_000;
const MAX_BUFFER = 10 * 1024 * 1024;
const OPTIONS = {
  encoding: 'utf8' as const,
  timeout: TIMEOUT_MS,
  maxBuffer: MAX_BUFFER,
  windowsHide: true,
};

/** A commit on a PR, with what is needed to pick the resolving ones. */
export interface PrCommit {
  sha: string;
  subject: string;
  committedAt: string;
  isMerge: boolean;
}

const runGh: GhRunner = async (args) => {
  // ghPath() is quoted for shell use; execFile takes the bare path.
  const { stdout } = await execFileAsync(ghPath().replace(/"/g, ''), args, OPTIONS);
  return stdout;
};

// --no-optional-locks: a read must never take index.lock from a working agent.
async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['--no-optional-locks', '-c', 'core.quotepath=false', ...args],
    { ...OPTIONS, cwd },
  );
  return stdout;
}

/**
 * Commits on a PR. `gh pr view --json commits` does not report parents, so the
 * REST endpoint is read (GitHub caps it at 250 commits).
 *
 * @param pr - Pull request. / PR
 * @param gh - gh runner. / gh実行関数
 * @returns Commits, oldest first. / コミット一覧
 * @throws {Error} When the repository is unknown or gh fails. / 取得失敗
 */
export async function readPullRequestCommitsWithDates(
  pr: PullRequestRef,
  gh: GhRunner = runGh,
): Promise<PrCommit[]> {
  if (!pr.repo) throw new Error('unknown repository for the pull request');
  const output = await gh([
    'api',
    '--paginate',
    `repos/${pr.repo}/pulls/${pr.number}/commits?per_page=100`,
    '--jq',
    '.[] | {sha, parents: [.parents[].sha], date: .commit.committer.date, ' +
      'subject: (.commit.message | split("\\n")[0])} | @json',
  ]);
  return output
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const c = JSON.parse(line) as {
        sha: string;
        parents: string[];
        date: string;
        subject: string;
      };
      return {
        sha: c.sha,
        subject: c.subject,
        committedAt: c.date,
        isMerge: c.parents.length > 1,
      };
    });
}

/**
 * Whether the commit object is available locally.
 *
 * @param cwd - Repository directory. / リポジトリの場所
 * @param sha - Commit id. / コミットID
 * @returns False when git answers that it does not have it. / 無ければ false
 * @throws {Error} When git itself cannot run there. / gitを実行できない場合
 */
export async function hasCommitObject(cwd: string, sha: string): Promise<boolean> {
  if (!existsSync(cwd)) throw new Error('repository directory is missing');
  try {
    await runGit(cwd, ['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch (err) {
    // A numeric code is git's own exit status; anything else (spawn, timeout) is a failure.
    if (typeof (err as { code?: unknown }).code === 'number') return false;
    throw err;
  }
}

const unquote = (path: string) => path.replace(/^"(.*)"$/, '$1');

/**
 * Files of a `git show` patch with their added and removed line counts.
 *
 * @param text - Patch output with `a/` and `b/` prefixes. / パッチ出力
 * @returns One entry per `diff --git` header. / 変更ファイル
 */
export function parsePatchFiles(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let current: ChangedFile | null = null;
  let inHunk = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const header = line.slice('diff --git '.length);
      const split = header.lastIndexOf(header.endsWith('"') ? ' "b/' : ' b/');
      const path = unquote(header.slice(split + 1)).replace(/^b\//, '');
      current = { path, status: 'modified', additions: 0, deletions: 0 };
      files.push(current);
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@')) {
      inHunk = true;
    } else if (inHunk) {
      if (line.startsWith('+') && current.additions !== null) current.additions++;
      if (line.startsWith('-') && current.deletions !== null) current.deletions++;
    } else if (line.startsWith('new file mode')) {
      current.status = 'added';
    } else if (line.startsWith('deleted file mode')) {
      current.status = 'deleted';
    } else if (line.startsWith('rename to ')) {
      current.status = 'renamed';
      current.path = unquote(line.slice('rename to '.length));
    } else if (line.startsWith('Binary files ')) {
      current.additions = null;
      current.deletions = null;
    }
  }
  return files;
}

/**
 * Files one commit changed. For a merge this is only what differs from git's own
 * automatic merge, i.e. what was resolved by hand.
 *
 * @param cwd - Repository directory. / リポジトリの場所
 * @param sha - Commit id. / コミットID
 * @param isMerge - Whether the commit has two or more parents. / マージコミットか
 * @returns Changed files. / 変更ファイル
 * @throws {Error} When git fails, times out or lacks `--remerge-diff`. / git失敗
 */
export async function readCommitPatchFiles(
  cwd: string,
  sha: string,
  isMerge: boolean,
): Promise<ChangedFile[]> {
  const output = await runGit(cwd, [
    'show',
    ...(isMerge ? ['--remerge-diff'] : []),
    '--format=',
    // The user's diff settings must not change the headers parsed above.
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    sha,
  ]);
  return parsePatchFiles(output);
}
