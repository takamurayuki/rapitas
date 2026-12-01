/**
 * repository-peers
 *
 * Finds the other themes that work on the same repository (Theme.workingDirectory)
 * and the tasks they are running (task 1552), so parallel-safety and the overlap
 * guard can look across a theme split such as theme 49. Not responsible for
 * judging overlaps.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { parseCompanions } from './companion-json';
import { isParkedResult } from './parked-mark';
import { isAwaitingThemeSlot } from './slot/theme-slot-policy';

/**
 * Normalize a working directory for "same repository" comparison: `\` → `/`,
 * no trailing `/`, lower case (Windows paths are case-insensitive).
 *
 * @param dir - Working directory / 作業ディレクトリ
 * @returns Normalized key, or null when empty / 正規化した値
 */
export function normalizeWorkingDirectory(dir: string | null | undefined): string | null {
  if (!dir || !dir.trim()) return null;
  return dir.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() || null;
}

type ThemeRow = { id: number; workingDirectory: string | null };

/**
 * Ids of every theme on the same repository as `themeId`, itself included.
 * A theme without a working directory is only itself. Read errors → itself.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @param cwd - Known working directory (skips one read) / 既知の作業ディレクトリ
 * @param options - `strict` rethrows read errors instead of returning itself / 厳密モード
 * @returns Theme ids and the normalized directory / テーマID一覧
 * @throws {Error} In strict mode when a read fails / 厳密モードで読み取り失敗時
 */
export async function repositoryThemeIds(
  prisma: PrismaClient,
  themeId: number,
  cwd?: string | null,
  options: PeerReadOptions = {},
): Promise<{ themeIds: number[]; cwd: string | null }> {
  // A client without the theme model (partial test doubles) has no peers to find.
  if (options.strict && typeof prisma.theme?.findMany !== 'function') {
    return { themeIds: [themeId], cwd: cwd ?? null };
  }
  try {
    let dir = cwd ?? null;
    if (dir == null) {
      const theme = await prisma.theme.findUnique({
        where: { id: themeId },
        select: { workingDirectory: true },
      });
      dir = theme?.workingDirectory ?? null;
    }
    const key = normalizeWorkingDirectory(dir);
    if (!key) return { themeIds: [themeId], cwd: dir };
    const themes = (await prisma.theme.findMany({
      where: { workingDirectory: { not: null } },
      select: { id: true, workingDirectory: true },
    })) as ThemeRow[];
    const ids = themes
      .filter((t) => normalizeWorkingDirectory(t.workingDirectory) === key)
      .map((t) => t.id);
    return { themeIds: [...new Set([themeId, ...ids])], cwd: dir };
  } catch (err) {
    if (options.strict) throw err;
    return { themeIds: [themeId], cwd: cwd ?? null };
  }
}

/** How peer reads treat failures. */
export interface PeerReadOptions {
  /**
   * Rethrow read errors (task 1574). The pre-implementer gate must tell an
   * unreadable peer list from an empty one; selection keeps the lenient default.
   */
  strict?: boolean;
}

/** A task running in another theme of the same repository. */
export interface PeerActiveTask {
  themeId: number;
  taskId: number;
}

/**
 * Running tasks of the OTHER themes on the same repository: each theme's head
 * and companions, plus any theme-tagged active queue item. A queued item that only waits for a
 * theme slot is not running (task 1574), nor is a parked one (task 1600). Read errors → [] unless
 * `strict`.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme being advanced / 対象テーマ
 * @param options - `strict` rethrows read errors / 厳密モード
 * @returns Peer tasks / 他テーマの動作中タスク
 * @throws {Error} In strict mode when a read fails / 厳密モードで読み取り失敗時
 */
export async function loadRepositoryPeerActiveTasks(
  prisma: PrismaClient,
  themeId: number,
  options: PeerReadOptions = {},
): Promise<PeerActiveTask[]> {
  try {
    const { themeIds } = await repositoryThemeIds(prisma, themeId, undefined, options);
    const peers = themeIds.filter((id) => id !== themeId);
    if (peers.length === 0) return [];
    const out = new Map<number, PeerActiveTask>();
    // NOTE: no `select` — companionTasksJson is pending client regeneration.
    const runs = (await prisma.themeAutoRun.findMany({
      where: { themeId: { in: peers }, status: { not: 'idle' } },
    })) as unknown as Array<{
      themeId: number;
      currentTaskId: number | null;
      companionTasksJson?: unknown;
    }>;
    for (const r of runs) {
      if (r.currentTaskId != null)
        out.set(r.currentTaskId, { themeId: r.themeId, taskId: r.currentTaskId });
      for (const c of parseCompanions(r.companionTasksJson)) {
        out.set(c.taskId, { themeId: r.themeId, taskId: c.taskId });
      }
    }
    const items = await prisma.workflowQueueItem.findMany({
      where: { themeId: { in: peers }, status: { in: ['queued', 'running', 'waiting_approval'] } },
      select: { taskId: true, themeId: true, status: true, result: true },
    });
    for (const i of items) {
      // Task 1600: a parked item gave its slot back and runs nothing — it is no peer.
      // A task in a slot (above) stays one regardless of its item's mark.
      if (isParkedResult(i.result)) continue;
      if (i.themeId != null && !out.has(i.taskId)) {
        if (i.status === 'queued' && (await isAwaitingThemeSlot(prisma, i.taskId))) continue;
        out.set(i.taskId, { themeId: i.themeId, taskId: i.taskId });
      }
    }
    return [...out.values()];
  } catch (err) {
    if (options.strict) throw err;
    return [];
  }
}
