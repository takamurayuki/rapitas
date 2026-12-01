/**
 * companion-skip-ids
 *
 * The task ids companion selection must never pick: blocked, already finished
 * and halted tasks of the theme (task 1683). The finished ones are limited to
 * rows the candidate query can return, so the read does not grow with the
 * number of done tasks. Not responsible for the running tasks or repository
 * peers the caller also excludes.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { timeStage } from '../tick/tick-stage-timer';
import { usesLegacyTickReads } from './tick-read-mode';

const log = createLogger('companion-skip-ids');

const TERMINAL_WORKFLOW_STATUSES = ['verify_done', 'completed'];
// The only statuses fetchSelectionCandidates returns.
const CANDIDATE_STATUSES = ['todo', 'in-progress'];

/**
 * Read the ids to exclude from a theme's companion candidates. A failed read
 * contributes no ids, as before.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @returns Task ids, possibly repeated / 除外するタスクID（重複あり）
 */
export async function loadCompanionSkipTaskIds(
  prisma: PrismaClient,
  themeId: number,
): Promise<number[]> {
  return timeStage('candidate_fetch', async () => {
    // A re-run needs the head path's stale-terminal reset; leave it to the head.
    const finished = { workflowStatus: { in: TERMINAL_WORKFLOW_STATUSES } };
    const skipRows = await prisma.task
      .findMany({
        where: {
          themeId,
          OR: [
            { status: 'blocked' },
            usesLegacyTickReads() ? finished : { status: { in: CANDIDATE_STATUSES }, ...finished },
          ],
        },
        select: { id: true },
      })
      .catch(() => [] as Array<{ id: number }>);
    const halted = await (
      prisma.task as unknown as {
        findMany: (args: unknown) => Promise<Array<{ id: number }>>;
      }
    )
      .findMany({ where: { themeId, haltReason: { not: null } }, select: { id: true } })
      .catch(() => [] as Array<{ id: number }>);
    return [...skipRows.map((t) => t.id), ...halted.map((t) => t.id)];
  });
}

/**
 * Whether the picked task carries a finished workflowStatus. The narrowed read
 * above misses a row that went from done back to todo between it and the
 * candidate query, so the pick is checked once more. A failed read says false.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Picked task / 選んだタスクID
 * @returns True when the pick must be dropped / 見送るべきなら true
 */
export async function isStaleTerminalPick(prisma: PrismaClient, taskId: number): Promise<boolean> {
  // The pre-task read already excluded every finished row.
  if (usesLegacyTickReads()) return false;
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true },
    });
    return TERMINAL_WORKFLOW_STATUSES.includes(task?.workflowStatus ?? '');
  } catch (err) {
    log.warn({ err, taskId }, 'stale-terminal re-read failed — keeping the pick');
    return false;
  }
}
