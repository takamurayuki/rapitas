/**
 * runtime-scope
 *
 * Whether a change can reach the app the runtime smoke launches. The smoke
 * starts only the app its start command names (`cd <dir> && ...`) and drives
 * it in a browser; a change outside that directory, and outside the repository
 * root whose files configure every package, cannot change what it sees. Not
 * responsible for launching or for reading the config (runtime-config.ts).
 *
 * NOTE: 2026-12-07 the smoke started the frontend dev server and a browser
 * (~1 min on several cores) for a backend-only task, on every verify and
 * bounce, while the app it launched talks to the running backend, not the
 * worktree's — so the backend change was never exercised by it anyway.
 */

/** `cd <dir> &&` at the start of the command, the directory optionally quoted. */
const CD_PREFIX = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*&&/;

/**
 * The repository-relative directory the start command launches the app from,
 * or null when it runs from the root or the directory cannot be trusted.
 *
 * @param start - The runtime config's start command / 起動コマンド
 * @returns App directory without "./" or a trailing slash, or null / アプリのディレクトリ
 */
export function runtimeAppDir(start: string): string | null {
  const m = CD_PREFIX.exec(start);
  if (!m) return null;
  const dir = (m[1] ?? m[2] ?? m[3]).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  // Absolute or upward paths may point anywhere; treat them as the whole repository.
  if (!dir || dir.startsWith('/') || /^[a-z]:/i.test(dir) || dir.split('/').includes('..')) {
    return null;
  }
  return dir;
}

/**
 * Whether the changed files can change what the runtime smoke sees. Unknown
 * (no changed files) and an app at the root count as touched, as before.
 *
 * @param start - The runtime config's start command / 起動コマンド
 * @param changedFiles - Repository-relative changed paths / 変更されたファイル
 * @returns True when the smoke must run / 起動して確かめる必要があれば true
 */
export function runtimeTouchedBy(start: string, changedFiles: readonly string[]): boolean {
  const dir = runtimeAppDir(start);
  if (dir === null || changedFiles.length === 0) return true;
  return changedFiles.some((raw) => {
    const path = raw.replace(/\\/g, '/');
    return !path.includes('/') || path.startsWith(`${dir}/`);
  });
}
