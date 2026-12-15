/**
 * self-review-evidence
 *
 * Server-side proof for a panel finding (task 1587): numbers the diff lines the
 * models cite, and checks that a cited file and line exist inside the worktree.
 * Does not judge whether the finding is right, and never returns file contents.
 */
import { createHash } from 'crypto';
import { constants } from 'fs';
import { open, realpath, type FileHandle } from 'fs/promises';
import { isAbsolute, join, relative, sep } from 'path';

/** Larger files are not accepted as evidence (and are never read). */
export const MAX_EVIDENCE_FILE_BYTES = 2 * 1024 * 1024;

/** What a later run can learn about a cited file. */
export type FileState = { state: 'ok'; hash: string } | { state: 'missing' | 'unreadable' };

/**
 * Prefix added and context lines with their new-file line number (`12|+code`),
 * so a model cites a line it can see instead of computing it from hunk headers.
 * Removed lines and headers stay as they are.
 *
 * @param patch - Unified diff of one file / 1ファイル分の差分
 * @returns The numbered patch / 行番号を付けた差分
 */
export function annotatePatchLines(patch: string): string {
  let next: number | null = null;
  return patch
    .split('\n')
    .map((line) => {
      const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        next = Number(hunk[1]);
        return line;
      }
      if (line.startsWith('diff --git ')) next = null;
      if (next === null || !(line.startsWith('+') || line.startsWith(' '))) return line;
      return `${next++}|${line}`;
    })
    .join('\n');
}

/**
 * Normalize a model-written path to the repo-relative form used for keys.
 *
 * @param file - Path as written / 記述されたパス
 * @returns Forward slashes without a leading `./` / 区切りを揃えたパス
 */
export function normalizeFindingPath(file: string): string {
  return file
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '');
}

type Loaded = { state: 'ok'; buffer: Buffer } | { state: 'missing' | 'unreadable' | 'too_large' };

// NOTE: The path comes from a model reading an untrusted diff, so it is confined
// to the worktree by its real path (symlinks and junctions are resolved first).
async function load(worktree: string, file: string): Promise<Loaded> {
  const rel = normalizeFindingPath(file);
  if (!rel || isAbsolute(rel) || /^[a-zA-Z]:|^\//.test(rel) || rel.split('/').includes('..')) {
    return { state: 'unreadable' };
  }
  let root: string;
  try {
    root = await realpath(worktree);
  } catch {
    // A vanished worktree must not look like "every cited file was deleted".
    return { state: 'unreadable' };
  }
  let handle: FileHandle | undefined;
  try {
    const target = await realpath(join(root, rel));
    const inside = relative(root, target);
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      return { state: 'unreadable' };
    }
    // Check and read through one handle, so the file cannot be swapped in between.
    // O_NONBLOCK: open now precedes the type check and must not hang on a FIFO
    // (the constant is undefined on Windows).
    handle = await open(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const info = await handle.stat();
    if (!info.isFile()) return { state: 'unreadable' };
    if (info.size > MAX_EVIDENCE_FILE_BYTES) return { state: 'too_large' };
    return { state: 'ok', buffer: await handle.readFile() };
  } catch (err) {
    return { state: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
  } finally {
    // A failed close must not replace a result that is already decided.
    await handle?.close().catch(() => {});
  }
}

const sha256 = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');

/** Line count where a trailing newline terminates the last line instead of adding one. */
function countLines(buffer: Buffer): number {
  let lines = 0;
  for (const byte of buffer) if (byte === 10) lines++;
  return buffer.length > 0 && buffer[buffer.length - 1] !== 10 ? lines + 1 : lines;
}

/**
 * Check that `file:line` exists in the worktree. The line count and the hash come
 * from the same read, so they cannot describe different versions of the file.
 *
 * @param worktree - Task worktree / タスクの worktree
 * @param file - Repo-relative path / 相対パス
 * @param line - 1-based line number / 行番号
 * @returns sha256 of the file, or null when the location does not exist / 実在すれば sha256、無ければ null
 */
export async function checkLocation(
  worktree: string,
  file: string,
  line: number,
): Promise<string | null> {
  if (!Number.isSafeInteger(line) || line < 1) return null;
  const loaded = await load(worktree, file);
  if (loaded.state !== 'ok' || line > countLines(loaded.buffer)) return null;
  return sha256(loaded.buffer);
}

/**
 * Read the current state of a cited file for the carry-over decision.
 *
 * @param worktree - Task worktree / タスクの worktree
 * @param file - Repo-relative path / 相対パス
 * @returns Hash, `missing` (deleted) or `unreadable` (keep the finding open) / 現在の状態
 */
export async function readFileState(worktree: string, file: string): Promise<FileState> {
  const loaded = await load(worktree, file);
  if (loaded.state === 'ok') return { state: 'ok', hash: sha256(loaded.buffer) };
  // Grown past the limit: it was under it when cited, so it has certainly changed.
  if (loaded.state === 'too_large') return { state: 'ok', hash: 'too_large' };
  return { state: loaded.state };
}
