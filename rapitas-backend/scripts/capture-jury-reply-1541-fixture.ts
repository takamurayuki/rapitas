/**
 * capture-jury-reply-1541-fixture
 *
 * File helpers for the task 1541 capture script: read the previous fixture without an
 * existence pre-check, and replace it atomically. Not responsible for the fixture's shape.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

/** Largest rawReply (characters) the capture script stores. */
export const MAX_REPLY_CHARS = 512 * 1024;
/** Largest fixture file (bytes): a max reply escaped by JSON (up to 6x) plus metadata. */
export const MAX_FIXTURE_BYTES = 4 * 1024 * 1024;

/**
 * Serialize a capture fixture after checking its model-supplied `rawReply`.
 *
 * @param fixture - Fixture holding the raw model reply / 生の応答を含む fixture
 * @returns Pretty JSON text ending in a newline / 末尾改行つきの JSON
 * @throws {TypeError} When rawReply is not a string / 文字列でないとき
 * @throws {RangeError} When rawReply exceeds MAX_REPLY_CHARS / 上限超過のとき
 */
export function buildFixtureText(fixture: { rawReply: unknown }): string {
  if (typeof fixture.rawReply !== 'string') throw new TypeError('rawReply must be a string');
  if (fixture.rawReply.length > MAX_REPLY_CHARS)
    throw new RangeError(`rawReply exceeds ${MAX_REPLY_CHARS} chars`);
  return `${JSON.stringify(fixture, null, 2)}\n`;
}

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
  // Re-encode to a fresh byte buffer and bound its size; the buffer, not the caller's string, is written.
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > MAX_FIXTURE_BYTES)
    throw new RangeError(`fixture content exceeds ${MAX_FIXTURE_BYTES} bytes`);
  const tmp = `${path}.${newSuffix()}.tmp`;
  // Only a file this call created may be removed: when the exclusive open fails, the path belongs
  // to someone else (a planted file or symlink) and must be left alone.
  let created = false;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    created = true;
    try {
      writeFileSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } finally {
    if (created) rmSync(tmp, { force: true });
  }
}

/**
 * Entry of the capture script's save step: read the previous fixture, let the caller build the
 * next one, validate its model-supplied rawReply, then replace the file atomically. Nothing is
 * created when validation fails.
 *
 * @param path - Fixture destination (a fixed path chosen by the caller, never external input) / fixture の保存先
 * @param build - Builds the next fixture from the previous one / 前回の fixture から次を作る
 * @throws {TypeError | RangeError} When rawReply is not a string or is too long / rawReply が不正
 */
export function saveCapturedFixture(
  path: string,
  build: (prev: Record<string, unknown>) => { rawReply: unknown },
): void {
  const prev = readJsonOrEmpty<Record<string, unknown>>(path);
  writeFileAtomic(path, buildFixtureText(build(prev)));
}
