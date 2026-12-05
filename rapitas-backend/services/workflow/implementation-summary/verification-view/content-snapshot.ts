/**
 * content-snapshot
 *
 * Records the content of the files a task changed when its self-verification
 * starts, and compares that record with the worktree later. Shared by the writer
 * (verification-job-runner) and the reader (implementation summary) so both hash
 * the same way. Never writes git objects and does not read file modes.
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createLogger } from '../../../../config/logger';
import { runGitCommand } from '../../../github/git-exec';

const log = createLogger('services:workflow:content-snapshot');

/** Path (repository relative) to blob id, or `deleted`. */
export type ContentSnapshot = Record<string, string>;

/** What the worktree holds now. */
export interface CurrentContent {
  /** Every path the task changes now, committed or not. */
  changedPaths: string[];
  /** Current values of the recorded paths. */
  hashes: ContentSnapshot;
}

const DELETED = 'deleted';
// Same cap as the fingerprint's untracked files; keeps the start event small.
const MAX_SNAPSHOT_FILES = 500;
// Keeps one command line below the Windows limit of 32k characters.
const HASH_BATCH = 50;
const HASH_TIMEOUT_MS = 5_000;
// The capture runs before the POST response, which must arrive within 30s.
const CAPTURE_TIMEOUT_MS = 8_000;

/**
 * Hash the bytes of worktree files as they are: no attributes, line-ending
 * conversion or clean filters (`-w` is never passed).
 *
 * @param workdir - Worktree root. / 作業ツリーのルート
 * @param paths - Repository relative paths. / リポジトリ相対パス
 * @returns Blob id per path, `deleted` for a missing file. / パスごとの値
 * @throws {Error} When a path is not a regular file or git fails. / 通常ファイル以外、gitの失敗
 */
export async function hashPaths(workdir: string, paths: string[]): Promise<ContentSnapshot> {
  const entries: [string, string][] = [];
  const present: string[] = [];
  for (const path of paths) {
    const info = await lstat(join(workdir, path)).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    });
    if (!info) entries.push([path, DELETED]);
    // A symlink would lead the read outside the worktree.
    else if (!info.isFile()) throw new Error(`not a regular file: ${path}`);
    else present.push(path);
  }
  for (let i = 0; i < present.length; i += HASH_BATCH) {
    const batch = present.slice(i, i + HASH_BATCH);
    // NOTE: Keep --no-filters: with filters a clean filter can hide an edit, and an
    // attribute-only merge changes the id of identical bytes.
    const output = await runGitCommand(
      ['--no-optional-locks', 'hash-object', '--no-filters', '--', ...batch],
      workdir,
      { timeoutMs: HASH_TIMEOUT_MS, skipLog: true },
    );
    const ids = output.split('\n').filter(Boolean);
    if (ids.length !== batch.length) throw new Error('hash-object returned an unexpected count');
    batch.forEach((path, index) => entries.push([path, ids[index].trim()]));
  }
  // fromEntries defines own properties, so a file named `__proto__` is kept.
  return Object.fromEntries(entries);
}

async function readSnapshot(
  workdir: string,
  preferredBaseBranch: string | null | undefined,
): Promise<ContentSnapshot | null> {
  // NOTE: Imported on demand. worktree-changes pulls in branch-name-generator and
  // with it ai-client; a static import would make every importer of the job runner
  // (and its tests that mock config partially) load that graph.
  const { readWorktreeChanges } = await import('../worktree-changes');
  const { files } = await readWorktreeChanges(workdir, { preferredBaseBranch });
  if (files.length > MAX_SNAPSHOT_FILES) {
    log.warn({ workdir, files: files.length }, '[content-snapshot] too many files, not recorded');
    return null;
  }
  return hashPaths(
    workdir,
    files.map((f) => f.path),
  );
}

/**
 * Record the content of every file the task changes now. A partial record would
 * hide changes, so any failure records nothing.
 *
 * @param workdir - Worktree root. / 作業ツリーのルート
 * @param preferredBaseBranch - Base branch of the task. / タスクの基準ブランチ
 * @param options - Time limit override. / 時間の上限
 * @returns The record, or null when it could not be made. Never throws. / 記録、作れなければnull
 */
export async function captureContentSnapshot(
  workdir: string,
  preferredBaseBranch: string | null | undefined,
  options: { timeoutMs?: number } = {},
): Promise<ContentSnapshot | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('content snapshot timed out')),
        options.timeoutMs ?? CAPTURE_TIMEOUT_MS,
      );
    });
    return await Promise.race([readSnapshot(workdir, preferredBaseBranch), deadline]);
  } catch (err) {
    log.warn({ err, workdir }, '[content-snapshot] not recorded, freshness will use HEAD');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Own keys only: a file may be named `constructor`. (Object.hasOwn is outside this tsconfig's lib.)
const hasPath = (snapshot: ContentSnapshot, path: string) =>
  Object.prototype.hasOwnProperty.call(snapshot, path);

/**
 * Whether the task's content differs from the record. Comparing the two lists for
 * equality would be wrong: merging the task into its base empties the current one.
 *
 * @param recorded - Record taken at verification time. / 検証時の記録
 * @param current - The worktree now. / 現在の中身
 * @returns True when changed, false when confirmed equal, null when unknown. / 変化の有無
 */
export function isContentChanged(
  recorded: ContentSnapshot,
  current: CurrentContent,
): boolean | null {
  if (current.changedPaths.some((path) => !hasPath(recorded, path))) return true;
  let unread = false;
  for (const [path, value] of Object.entries(recorded)) {
    if (!hasPath(current.hashes, path)) unread = true;
    else if (current.hashes[path] !== value) return true;
  }
  return unread ? null : false;
}
