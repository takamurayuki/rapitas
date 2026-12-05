/**
 * PrePrBaseSyncCaches
 *
 * Removes the frontend's Next.js build output from a task worktree before the
 * pre-PR base sync. The verify phase's runtime check leaves `.next` built for
 * the tree it saw; once base is merged in (or a merge is aborted) that output
 * no longer matches the sources. The re-verify's runtime check then spends its
 * whole health-check window recompiling against the stale cache (task 1801,
 * 2026-12-06), and the pre-push typecheck, which includes `.next/dev/types`,
 * fails in seconds (task 1654, same night).
 * Not responsible for any other generated output.
 */
import { join } from 'path';
import { createLogger } from '../../config/logger';

const log = createLogger('workflow:pre-pr-base-sync-caches');

// NOTE: Imported lazily — tests of sibling modules replace 'fs/promises' with
// readFile/writeFile only, and a static `rm` import would fail to link there.
async function removeDir(path: string): Promise<void> {
  const { rm } = await import('fs/promises');
  await rm(path, { recursive: true, force: true });
}

/** Next.js output directories under the frontend package; all are rebuilt on demand. */
export const NEXT_BUILD_DIRS = ['rapitas-frontend/.next', 'rapitas-frontend/.next-tauri'];

/**
 * Delete the Next.js build output in a worktree. Never throws: a directory that
 * cannot be removed is logged and left for the caller's normal path.
 *
 * @param gitCwd - Task worktree root / タスクの worktree のルート
 * @param remove - Directory remover, injectable for tests / 削除の実装
 * @returns Directories that were removed or already absent / 片付いたディレクトリ
 */
export async function clearNextBuildCaches(
  gitCwd: string,
  remove: (path: string) => Promise<void> = removeDir,
): Promise<string[]> {
  const cleared: string[] = [];
  for (const dir of NEXT_BUILD_DIRS) {
    try {
      await remove(join(gitCwd, dir));
      cleared.push(dir);
    } catch (err) {
      log.warn({ err, gitCwd, dir }, '[base-sync] could not clear Next.js build output');
    }
  }
  return cleared;
}
