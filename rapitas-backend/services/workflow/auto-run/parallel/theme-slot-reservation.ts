/**
 * theme-slot-reservation
 *
 * Reserves one slot of a theme's running set under the per-theme cap with a
 * single compare-and-set on the very ThemeAutoRun state the cap was checked
 * against (task 1554 R2). A reader that counted the set, then lost a race to
 * another reservation, gets a 0-row update and re-counts instead of writing
 * past the cap.
 * Not responsible for choosing which task to reserve or for the global cap.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { activeTaskIds, casUpdate, loadThemeActiveSet, MAX_CAS_ATTEMPTS } from './theme-active-set';
import { serializeCompanions } from './companion-json';

/** Result of {@link reserveThemeSlot}. */
export type ReservationResult = 'reserved' | 'full' | 'failed';

/**
 * Reserve a theme slot for a task only while the theme is below its cap.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @param taskId - Task to reserve for / 予約するタスク
 * @param now - Tenure origin (epoch ms) / 在籍開始時刻
 * @param cap - Per-theme cap / テーマ内の上限
 * @param countsAgainstCap - Whether a member occupies a slot (parked members do not) / 枠を占有する成員か
 * @returns reserved, full (cap reached), or failed (unreadable / lost every race) / 予約結果
 */
export async function reserveThemeSlot(
  prisma: PrismaClient,
  themeId: number,
  taskId: number,
  now: number,
  cap: number,
  countsAgainstCap: (memberTaskId: number) => boolean = () => true,
): Promise<ReservationResult> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const set = await loadThemeActiveSet(prisma, themeId);
    if (!set.readable) return 'failed';
    const members = activeTaskIds(set);
    if (members.includes(taskId)) return 'reserved';
    // NOTE: the count and the write below use the same `set`; the write's WHERE pins it.
    if (members.filter(countsAgainstCap).length >= cap) return 'full';
    try {
      const ok =
        set.headTaskId == null
          ? await casUpdate(
              prisma,
              {
                themeId,
                status: 'running',
                enabled: true,
                currentTaskId: null,
                companionTasksJson: set.raw,
              },
              { currentTaskId: taskId, lastRunAt: new Date(now) },
            )
          : await casUpdate(
              prisma,
              {
                themeId,
                status: 'running',
                enabled: true,
                currentTaskId: set.headTaskId,
                companionTasksJson: set.raw,
              },
              {
                companionTasksJson: serializeCompanions([
                  ...set.companions,
                  { taskId, since: now },
                ]),
              },
            );
      if (ok) return 'reserved';
    } catch {
      return 'failed';
    }
  }
  return 'failed';
}
