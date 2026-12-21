/**
 * capture-jury-reply-1541-fixture
 *
 * File helpers for the task 1541 capture script: read the previous fixture without an
 * existence pre-check, and replace it atomically. Not responsible for the fixture's shape.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

/** Largest fixture body the capture script writes (the jury reply is stored whole). */
export const MAX_FIXTURE_CHARS = 512 * 1024;

/**
 * Read and parse a JSON file, treating a missing file as an empty record.
 *
 * @param path - Fixture path / fixture のパス
 * @returns Parsed JSON, or `{}` when the file does not exist / 解析結果（無ければ空）
 * @throws Any read or parse error other than ENOENT; a corrupt record is never overwritten / ENOENT 以外は投げ直す
 */
export function readJsonOrEmpty<T extends object>(path: string): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return {} as T;
  }
}

/**
 * Write beside the target and rename over it, so a reader or a concurrent capture never sees a
 * half-written file. The temp file is removed even when the write or rename fails.
 *
 * @param path - Destination / 書き込み先
 * @param content - File content / 内容
 * @param newSuffix - Temp-name generator; tests pin it to collide with a planted file / 一時名の生成（テスト用）
 */
export function writeFileAtomic(
  path: string,
  content: string,
  newSuffix: () => string = randomUUID,
): void {
  // Unpredictable name plus 'wx': a pre-planted file or symlink makes the write fail instead of
  // being followed and truncated.
  // Validate before any file exists: the content comes from an AI reply (CodeQL js/http-to-file-access).
  if (typeof content !== 'string') throw new TypeError('fixture content must be a string');
  if (content.length > MAX_FIXTURE_CHARS)
    throw new RangeError(`fixture content exceeds ${MAX_FIXTURE_CHARS} chars`);
  const tmp = `${path}.${newSuffix()}.tmp`;
  // Only a file this call created may be removed: when the exclusive open fails, the path belongs
  // to someone else (a planted file or symlink) and must be left alone.
  let created = false;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    created = true;
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } finally {
    if (created) rmSync(tmp, { force: true });
  }
}
