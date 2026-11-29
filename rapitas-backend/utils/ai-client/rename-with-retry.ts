/**
 * rename-with-retry
 *
 * Atomic-replace rename that survives Windows' transient sharing violations. An indexer
 * or virus scan briefly holding the destination makes rename fail with EPERM / EBUSY /
 * EACCES although nothing is wrong. Not responsible for what the caller writes.
 */
import { rename } from 'node:fs/promises';

/** Codes Windows returns while another process briefly holds the file. */
const TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** A rename that still failed with a transient code after every retry. */
export class TransientRenameError extends Error {
  constructor(override readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'TransientRenameError';
  }
}

/**
 * Rename `from` over `to`, retrying transient sharing errors with a short backoff.
 *
 * @param from - Temporary file / 一時ファイル
 * @param to - Destination that is atomically replaced / 置き換え先
 * @param delaysMs - Waits between attempts / 再試行の間隔
 * @throws {TransientRenameError} When every attempt hit a transient code / すべて一時的なエラーで失敗したとき
 */
export async function renameWithRetry(
  from: string,
  to: string,
  delaysMs: readonly number[] = [25, 50, 100, 200, 400],
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (!TRANSIENT_CODES.has(code)) throw err;
      if (attempt >= delaysMs.length) throw new TransientRenameError(err);
      await new Promise((r) => setTimeout(r, delaysMs[attempt]));
    }
  }
}
