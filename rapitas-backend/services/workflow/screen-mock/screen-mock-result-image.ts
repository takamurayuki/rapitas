/**
 * screen-mock-result-image
 *
 * Reads the finished-screen screenshot of a task for the result check (#1977). Only two fixed
 * names map to two fixed files; the name is never used to build a path.
 * Not responsible for HTTP (routes/workflow/screen-result-image.routes.ts) or for taking the image.
 */
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

/** The largest image served, in bytes. */
export const MAX_RESULT_IMAGE_BYTES = 5 * 1024 * 1024;

// NOTE: A fixed table, looked up with an own-property check — the raw name never reaches the file system.
const IMAGE_FILES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  result: ['.wf-screens', 'result.png'],
  'result-dark': ['.wf-screens', 'result-dark.png'],
});

/** The first 8 bytes of every PNG file. */
export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Outcome of a read. */
export type ResultImageOutcome =
  | { kind: 'ok'; bytes: Buffer }
  | { kind: 'bad_name' | 'not_found' | 'too_large' | 'not_png' };

/** What a stat reports; dev and ino identify the file itself, not the path it was reached by. */
export interface ResultImageStat {
  isFile(): boolean;
  isSymbolicLink?(): boolean;
  size: number | bigint;
  dev?: number | bigint;
  ino?: number | bigint;
}

/** An opened file: later reads touch this file, whatever happens to the path. */
export interface ResultImageHandle {
  stat(): Promise<ResultImageStat>;
  /** Reads at most `max` bytes from the start. */
  read(max: number): Promise<Buffer>;
  close(): Promise<void>;
}

/** File operations, injectable so tests can count calls. */
export interface ResultImageIo {
  worktreeOf: (taskId: number) => Promise<string | null>;
  /** lstat: a link at the path is reported as a link, not followed. */
  stat: (file: string) => Promise<ResultImageStat>;
  open: (file: string) => Promise<ResultImageHandle>;
  /** Resolves links in every path segment, not only the last one. */
  realpath: (file: string) => Promise<string>;
}

/** The real file operations (without the task lookup); tests wrap them to inject interleavings. */
export const fsResultImageIo: Omit<ResultImageIo, 'worktreeOf'> = {
  stat: (file) => lstat(file, { bigint: true }),
  open: async (file) => {
    const handle = await open(file, 'r');
    return {
      stat: () => handle.stat({ bigint: true }),
      read: async (max) => {
        const buf = Buffer.alloc(max);
        let filled = 0;
        while (filled < max) {
          const { bytesRead } = await handle.read(buf, filled, max - filled, filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        return buf.subarray(0, filled);
      },
      close: () => handle.close(),
    };
  },
  realpath: (file) => realpath(file),
};

const defaultIo: ResultImageIo = {
  // Lazy: screen-mock-result-question imports the view, which imports this module.
  worktreeOf: async (taskId) => (await import('./screen-mock-result-question')).worktreeOf(taskId),
  ...fsResultImageIo,
};

/**
 * Whether the name is one of the two served names.
 *
 * @param name - Raw name from the URL / URL の名前
 * @returns True only for an exact match / 完全一致のときだけ true
 */
export function isResultImageName(name: unknown): name is string {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(IMAGE_FILES, name);
}

/**
 * The file of a served name inside a worktree.
 *
 * @param worktree - Worktree root / worktree のルート
 * @param name - A served name / 配信する名前
 * @returns Absolute path, or null for any other name / パス。他の名前は null
 */
export function resultImageFile(worktree: string, name: string): string | null {
  return isResultImageName(name) ? path.join(worktree, ...IMAGE_FILES[name]) : null;
}

/**
 * Read one screenshot of a task.
 *
 * @param taskId - Task / タスク
 * @param name - `result` or `result-dark` / 名前
 * @param io - File operations (tests) / ファイル操作
 * @returns The bytes, or why there are none / 画像、または無い理由
 */
export async function readResultImage(
  taskId: number,
  name: unknown,
  io: ResultImageIo = defaultIo,
): Promise<ResultImageOutcome> {
  if (!isResultImageName(name)) return { kind: 'bad_name' };
  try {
    const worktree = await io.worktreeOf(taskId);
    if (!worktree) return { kind: 'not_found' };
    const file = path.join(worktree, ...IMAGE_FILES[name]);
    const early = await io.stat(file);
    if (!early.isFile() || early.isSymbolicLink?.() || early.size <= 0)
      return { kind: 'not_found' };
    // NOTE: The file is opened ONCE and every later check and the read use this handle. Checking a
    // path and then reading the path again lets a parent directory be swapped in between.
    const handle = await io.open(file);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size <= 0) return { kind: 'not_found' };
      if (info.size > MAX_RESULT_IMAGE_BYTES) return { kind: 'too_large' };
      // The real path must be exactly the fixed path under the real worktree: a linked parent
      // (.wf-screens) is refused even when it points inside the worktree.
      const [realFile, realRoot] = await Promise.all([io.realpath(file), io.realpath(worktree)]);
      if (path.relative(path.join(realRoot, ...IMAGE_FILES[name]), realFile) !== '') {
        return { kind: 'not_found' };
      }
      // The opened file must be the file at that verified path (same device and inode).
      const verified = await io.stat(realFile);
      if (verified.isSymbolicLink?.() || verified.ino !== info.ino || verified.dev !== info.dev) {
        return { kind: 'not_found' };
      }
      const bytes = await handle.read(MAX_RESULT_IMAGE_BYTES + 1);
      if (bytes.length === 0) return { kind: 'not_found' };
      if (bytes.length > MAX_RESULT_IMAGE_BYTES) return { kind: 'too_large' };
      // Only a PNG is served: any other file placed at the fixed path is not returned.
      if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
        return { kind: 'not_png' };
      }
      return { kind: 'ok', bytes };
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    // A read error is "no image"; the path is never reported.
    return { kind: 'not_found' };
  }
}
