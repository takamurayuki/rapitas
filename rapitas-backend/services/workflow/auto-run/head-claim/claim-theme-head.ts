/**
 * Claim Theme Head
 *
 * Conditional (compare-and-set) write of a theme's head slot for the resume redispatch path
 * (task 1629). Not responsible for deciding whether the task should claim the head — the caller
 * reads the state and passes the value it saw.
 */
import { prisma } from '../../../../config';

/**
 * Put `taskId` into the theme's head slot only if the row still looks as the caller read it.
 *
 * The write is one `updateMany` whose `where` holds the read `currentTaskId` plus
 * `enabled: true` and `status: 'running'`, so a head taken by CI repair, or a stop/pause made
 * while the caller awaited its enqueue, is left untouched.
 *
 * @param themeId - Theme whose head slot to claim. / 対象テーマID
 * @param expectedCurrentTaskId - Head value the caller read (null = empty). / 読み取ったときの先頭の値（null は空）
 * @param taskId - Task to place in the head slot. / 先頭に入れるタスクID
 * @returns true when exactly one row was written. / 1行書き込めたら true
 */
export async function claimThemeHeadIfUnchanged(
  themeId: number,
  expectedCurrentTaskId: number | null,
  taskId: number,
): Promise<boolean> {
  const result = await prisma.themeAutoRun.updateMany({
    where: { themeId, enabled: true, status: 'running', currentTaskId: expectedCurrentTaskId },
    // lastRunAt is the hang backstop's origin; rebasing it keeps the question's wait uncounted.
    data: { currentTaskId: taskId, lastRunAt: new Date(), lastError: null },
  });
  return result.count === 1;
}
