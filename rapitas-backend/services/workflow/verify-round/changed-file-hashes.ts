/**
 * changed-file-hashes
 *
 * Per-file content hashes of a task branch's changed files, for the verifier
 * round's "files changed since last round" (task 1583 F4). Uses the shared
 * getDiff in strict mode, so a failed fetch throws instead of looking like
 * "no changes"; an unreadable hash or too many files throws as well. The
 * caller (verify-round-io.ts) records a throw as unknown (`null`) and does not
 * narrow the next round. Not responsible for finding the worktree.
 */
import type { FileDiffRecord } from '../../agents/orchestrator/git-operations/core/diff-structured';

/** Upper bound of hashed files — keeps one round's stored record small. */
export const MAX_HASHED_FILES = 300;

/** Collaborators; the defaults call the shared getDiff and `git hash-object`. */
export interface ChangedFileHashDeps {
  getDiff(
    workingDirectory: string,
    pathExists: undefined,
    preferredBaseBranch: string | undefined,
    options: { strict: boolean },
  ): Promise<Pick<FileDiffRecord, 'filename' | 'status'>[]>;
  hashObject(path: string, cwd: string): Promise<string>;
}

async function defaultDeps(): Promise<ChangedFileHashDeps> {
  const [{ getDiff }, { runGitCommand }] = await Promise.all([
    import('../../agents/orchestrator/git-operations/core/diff-structured'),
    import('../../github/git-exec'),
  ]);
  return {
    getDiff: (wd, _exists, base, options) => getDiff(wd, undefined, base, options),
    hashObject: (path, cwd) =>
      runGitCommand(['hash-object', '--', path], cwd, { timeoutMs: 5_000, skipLog: true }),
  };
}

/**
 * Hash every file the branch changed. Throws on any failure (never returns a
 * partial or placeholder map).
 *
 * @param worktreePath - Task worktree / タスクの worktree
 * @param preferredBaseBranch - The branch the worktree was cut from / 分岐元ブランチ
 * @param injected - Deps override (tests) / 依存の差し替え
 * @returns path → hash, `deleted` for removed files / パスとハッシュの対応
 * @throws {Error} When the diff, a hash, or the file count makes the result unknowable / 取得できない場合
 */
export async function computeChangedFileHashes(
  worktreePath: string,
  preferredBaseBranch: string | null,
  injected?: ChangedFileHashDeps,
): Promise<Record<string, string>> {
  const d = injected ?? (await defaultDeps());
  const records = await d.getDiff(worktreePath, undefined, preferredBaseBranch ?? undefined, {
    strict: true,
  });
  // NOTE: Truncating would hide changes in the dropped files; unknown is safer.
  if (records.length > MAX_HASHED_FILES)
    throw new Error(`changed-file-hashes: too many files (${records.length})`);
  const out: Record<string, string> = {};
  for (const r of records) {
    if (r.status === 'removed' || r.status === 'deleted') {
      out[r.filename] = 'deleted';
      continue;
    }
    // NOTE: An unreadable file must not get a placeholder: two equal placeholders
    // would read as "unchanged" and count new findings as late.
    const hash = (
      await d.hashObject(r.filename, worktreePath).catch((err: unknown) => {
        throw new Error(`changed-file-hashes: unreadable ${r.filename}`, { cause: err });
      })
    ).trim();
    if (!hash) throw new Error(`changed-file-hashes: unreadable ${r.filename}`);
    out[r.filename] = hash;
  }
  return out;
}
