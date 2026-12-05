/**
 * PrePrBaseSyncCaches
 *
 * Removes the route types Next.js generated in a task worktree before the
 * pre-PR base sync. The verify phase's runtime check leaves `.next/dev/types`
 * describing the tree it saw; once base is merged in (or a merge is aborted)
 * they no longer match the sources, and the pre-push typecheck, whose tsconfig
 * includes them, fails in seconds (task 1654, 2026-12-06).
 * Not responsible for the compile cache, which it deliberately keeps.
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

// NOTE: Only the generated types go. Removing all of `.next` threw away the
// Turbopack cache, and the cold compile of "/" took ~142s against the runtime
// check's 120s window, so every re-verify after a base sync failed (task 1800).
/** Generated route-type directories; Next.js writes them again on the next start. */
export const NEXT_BUILD_DIRS = ['rapitas-frontend/.next/dev/types', 'rapitas-frontend/.next/types'];

/**
 * Delete the generated Next.js route types in a worktree. Never throws: a directory that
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
      log.warn({ err, gitCwd, dir }, '[base-sync] could not clear Next.js route types');
    }
  }
  return cleared;
}
