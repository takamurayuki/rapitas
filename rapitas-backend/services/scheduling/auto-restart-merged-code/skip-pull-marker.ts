/**
 * SkipPullMarker
 *
 * The one-shot file that asks dev.js not to pull on the next exit-75 restart.
 * dev.js pulls on every exit-75 restart (#1563), so without it a restart-only
 * request would still fast-forward a clean checkout. dev.js deletes the file
 * when it reads it (rapitas-desktop/scripts/dev-stack/backend/skip-pull-marker.cjs).
 * Not responsible for deciding when to skip — only restart-only.ts writes it.
 */
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

/** File name inside the data directory; dev.js reads the same name. */
export const SKIP_PULL_MARKER_FILE = '.restart-skip-pull-once';

/**
 * The data directory dev.js hands the backend as RAPITAS_DATA_DIR.
 * NOTE: Same resolution as settings-store.ts's dataDir(); duplicated rather
 * than exported so the settings-store mocks need no new export.
 */
function markerPath(): string {
  const dir = process.env.RAPITAS_DATA_DIR?.trim() || join(homedir(), '.rapitas');
  return join(dir, SKIP_PULL_MARKER_FILE);
}

/**
 * Leave the marker for dev.js. Unlike settings-store's writes this throws:
 * a marker that silently failed would make the restart pull after all.
 *
 * @param at - Epoch ms of the request; dev.js ignores a stale marker / 依頼時刻
 * @throws {Error} When the directory or the file cannot be written / 書き込めない場合
 */
export function writeSkipPullMarker(at: number): void {
  const file = markerPath();
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, String(at));
}

/** Remove the marker; a missing file or a failed removal is ignored. */
export function clearSkipPullMarker(): void {
  try {
    rmSync(markerPath(), { force: true });
  } catch {
    // NOTE: dev.js also ignores a marker older than its age limit.
  }
}
