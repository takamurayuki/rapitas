/**
 * worktree-changes
 *
 * Reads what a task worktree changed since it left its base branch: files with
 * line counts (committed and uncommitted together), commits and branch name.
 * Not responsible for checking that the directory is still a worktree, for
 * fetching, or for patch bodies.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { runGitCommand } from '../../github/git-exec';
import { assertSafeGitRef } from '../../../utils/common/branch-name-generator';

/** Kind of change to one file. */
export type ChangedFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

/** One changed file; counts are null when they cannot be measured cheaply. */
export interface ChangedFile {
  path: string;
  status: ChangedFileStatus;
  additions: number | null;
  deletions: number | null;
}

/** One commit on the task branch. */
export interface CommitEntry {
  sha: string;
  subject: string;
}

/** Everything read from one worktree. */
export interface WorktreeChanges {
  files: ChangedFile[];
  commits: CommitEntry[];
  branch: string | null;
  head: string | null;
}

/** Git runner, injectable so tests can observe timeouts and failures. */
export type GitRunner = (
  args: string[],
  cwd: string,
  opts: { timeoutMs: number; skipLog?: boolean },
) => Promise<string>;

/** No merge base with any candidate branch: a partial diff would look complete. */
export class BaseNotFoundError extends Error {
  constructor() {
    super('base_not_found');
    this.name = 'BaseNotFoundError';
  }
}

const GIT_TIMEOUT_MS = 5_000;
const MAX_COMMITS = 100;
const MAX_COUNTED_UNTRACKED = 500;
const MAX_COUNTED_BYTES = 1024 * 1024;
const BINARY_SNIFF_BYTES = 8_000;

type Git = (args: string[], skipLog?: boolean) => Promise<string>;

/** The newer of the `origin/<name>` and `<name>` merge bases; origin when diverged. */
async function mergeBaseFor(git: Git, name: string): Promise<string | null> {
  const read = (ref: string) => git(['merge-base', 'HEAD', ref], true).catch(() => null);
  const remote = await read(`origin/${name}`);
  const local = await read(name);
  if (!remote || !local || remote === local) return remote || local;
  const localIsNewer = await git(['merge-base', '--is-ancestor', remote, local], true).then(
    () => true,
    () => false,
  );
  return localIsNewer ? local : remote;
}

async function resolveBase(git: Git, preferred?: string | null): Promise<string> {
  const names = [...new Set([preferred, 'develop', 'main', 'master'])];
  for (const name of names) {
    if (!name) continue;
    try {
      assertSafeGitRef(name);
    } catch {
      continue; // a malformed configured branch must not reach git
    }
    const base = await mergeBaseFor(git, name);
    if (base) return base;
  }
  throw new BaseNotFoundError();
}

function splitNul(output: string): string[] {
  return output.split('\0').filter(Boolean);
}

async function readTracked(git: Git, base: string): Promise<ChangedFile[]> {
  // --no-renames keeps numstat and name-status keyed by the same single path.
  const args = (mode: string) => ['diff', mode, '-z', '--no-renames', base];
  const [numstat, nameStatus] = await Promise.all([
    git(args('--numstat')),
    git(args('--name-status')),
  ]);
  const tokens = splitNul(nameStatus);
  const statuses = new Map<string, ChangedFileStatus>();
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const letter = tokens[i].trim()[0];
    statuses.set(tokens[i + 1], letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : 'modified');
  }
  return splitNul(numstat).map((record) => {
    const [added, deleted, ...rest] = record.split('\t');
    const path = rest.join('\t');
    return {
      path,
      status: statuses.get(path) ?? 'modified',
      additions: added === '-' ? null : Number(added),
      deletions: deleted === '-' ? null : Number(deleted),
    };
  });
}

async function countLines(file: string): Promise<number | null> {
  // NOTE: Check and read the SAME open handle. A path-based lstat followed by a
  // path-based readFile lets the file be swapped in between (CodeQL
  // js/file-system-race). O_NOFOLLOW keeps a symlink from leading the read
  // outside the worktree; it is 0 on Windows, where git rarely checks out links.
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(
    () => null,
  );
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_COUNTED_BYTES) return null;
    const content = await handle.readFile();
    if (content.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return null;
    let lines = 0;
    for (const byte of content) if (byte === 10) lines++;
    return content.length > 0 && content[content.length - 1] !== 10 ? lines + 1 : lines;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readUntracked(git: Git, workdir: string): Promise<ChangedFile[]> {
  const output = await git(['ls-files', '--others', '--exclude-standard', '-z']);
  // `.wf-*` files are throw-away report transports, never part of the change.
  const paths = splitNul(output).filter((p) => !p.split('/').pop()?.startsWith('.wf-'));
  const files: ChangedFile[] = [];
  for (const [index, path] of paths.entries()) {
    const additions = index < MAX_COUNTED_UNTRACKED ? await countLines(join(workdir, path)) : null;
    files.push({ path, status: 'added', additions, deletions: additions === null ? null : 0 });
  }
  return files;
}

/**
 * Read the worktree's changes against its base branch.
 *
 * @param workdir - Verified worktree root. / 検査済みの作業用の場所
 * @param options - Preferred base branch and git runner. / 優先ベースとgit実行関数
 * @returns Files, commits, branch and HEAD. / 変更ファイル・コミット・ブランチ
 * @throws {BaseNotFoundError} When no candidate has a merge base. / 分岐点が取れない場合
 * @throws {Error} When a git command fails or times out. / gitの失敗・時間切れ
 */
export async function readWorktreeChanges(
  workdir: string,
  options: { preferredBaseBranch?: string | null; git?: GitRunner },
): Promise<WorktreeChanges> {
  const run = options.git ?? runGitCommand;
  // --no-optional-locks: a read must never take index.lock from a working agent.
  const git: Git = (args, skipLog) =>
    run(['--no-optional-locks', ...args], workdir, { timeoutMs: GIT_TIMEOUT_MS, skipLog });

  const head = await git(['rev-parse', 'HEAD']);
  const base = await resolveBase(git, options.preferredBaseBranch);
  const tracked = await readTracked(git, base);
  const known = new Set(tracked.map((f) => f.path));
  const untracked = (await readUntracked(git, workdir)).filter((f) => !known.has(f.path));
  const log = await git(['log', '--format=%H%x09%s', '-n', String(MAX_COMMITS), `${base}..HEAD`]);
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);

  return {
    files: [...tracked, ...untracked],
    commits: log
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf('\t');
        return { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
      }),
    branch: branch && branch !== 'HEAD' ? branch : null,
    head: head || null,
  };
}
