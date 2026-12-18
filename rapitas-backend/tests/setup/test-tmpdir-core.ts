/**
 * test-tmpdir-core
 *
 * Decides where Windows test runs put their scratch files and keeps that
 * folder from growing without bound. Not responsible for Defender itself:
 * scripts/windows/defender-exclusions.ps1 excludes the folder on request.
 *
 * Why: tests create SQLite databases under mkdtemp(tmpdir()) with random names
 * all over %TEMP%, and Defender rescanned their journals ~25,000 times in three
 * minutes (Get-MpPerformanceReport, 2026-12-07). One fixed folder can be
 * excluded once instead.
 */
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

/** Marker whose mtime records the last prune, so a run of many files prunes once. */
const PRUNE_MARKER = '.last-prune';
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Resolve the scratch root for this test run.
 *
 * @param env - Process environment / 環境変数
 * @param platform - process.platform / 実行プラットフォーム
 * @param home - User home directory / ホームディレクトリ
 * @returns Root folder, or null to keep the system temp / 作り先（システムの Temp のままなら null）
 */
export function resolveTestTmpRoot(
  env: Record<string, string | undefined>,
  platform: string,
  home: string,
): string | null {
  const override = env.RAPITAS_TEST_TMPDIR;
  if (override === 'off') return null;
  if (override) return override;
  return platform === 'win32' ? join(home, '.rapitas', 'tmp') : null;
}

/**
 * Point every temp-directory variable at the root; os.tmpdir() reads them on each call.
 *
 * @param env - Environment to change (process.env in the preload) / 書き換える環境変数
 * @param root - Scratch root / 作り先
 */
export function applyTestTmpdir(env: Record<string, string | undefined>, root: string): void {
  env.TEMP = root;
  env.TMP = root;
  env.TMPDIR = root;
}

/**
 * Remove top-level entries older than maxAgeMs, at most once per hour.
 *
 * @param root - Scratch root / 作り先
 * @param now - Current time in ms / 現在時刻
 * @param maxAgeMs - Age after which an entry is left over from a finished run / 残骸とみなす経過時間
 * @param afterOpen - Test seam run right after the marker handle is opened / マーカーを開いた直後に呼ぶテスト用フック
 * @returns Whether a prune ran / 掃除を実行したか
 */
export function pruneStaleEntries(
  root: string,
  now: number,
  maxAgeMs: number,
  afterOpen?: () => void,
): boolean {
  const marker = join(root, PRUNE_MARKER);
  // One handle covers the freshness check and the later rewrite, so the path is resolved once.
  // O_CREAT without O_EXCL opens or creates in a single call (no open-then-create fallback), and
  // a just-created marker is empty, which means "never pruned". Not O_APPEND: Windows cannot
  // truncate an append handle (EPERM). Mode 0600 keeps the marker private in a shared temp dir.
  let fd: number | undefined;
  try {
    fd = openSync(marker, constants.O_RDWR | constants.O_CREAT, 0o600);
    afterOpen?.();
    const st = fstatSync(fd);
    if (st.size > 0 && now - st.mtimeMs < PRUNE_INTERVAL_MS) {
      closeSync(fd);
      return false;
    }
  } catch {
    // Marker cannot be opened (or checked): prune now and skip the rewrite.
    if (fd !== undefined) closeSync(fd);
    fd = undefined;
  }
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    if (fd !== undefined) closeSync(fd);
    return false;
  }
  for (const name of names) {
    if (name === PRUNE_MARKER) continue;
    const path = join(root, name);
    try {
      // NOTE: maxAgeMs must exceed any single run; a concurrent run's live folder is newer than that.
      if (now - statSync(path).mtimeMs > maxAgeMs) rmSync(path, { recursive: true, force: true });
    } catch {
      // Locked or already gone: leave it for the next prune.
    }
  }
  if (fd !== undefined) {
    try {
      ftruncateSync(fd, 0);
      writeSync(fd, String(now), 0);
    } catch {
      // Unwritable marker only means the next run prunes again.
    } finally {
      closeSync(fd);
    }
  }
  return true;
}

/**
 * Create the root, redirect temp variables to it, and prune leftovers.
 *
 * @param env - process.env / 環境変数
 * @param platform - process.platform / 実行プラットフォーム
 * @param home - User home directory / ホームディレクトリ
 * @returns The root in use, or null when unchanged / 使う作り先（変更しなければ null）
 */
export function setupTestTmpdir(
  env: Record<string, string | undefined>,
  platform: string,
  home: string,
): string | null {
  const root = resolveTestTmpRoot(env, platform, home);
  if (!root) return null;
  try {
    mkdirSync(root, { recursive: true });
  } catch {
    return null;
  }
  applyTestTmpdir(env, root);
  pruneStaleEntries(root, Date.now(), 24 * 60 * 60 * 1000);
  return root;
}
