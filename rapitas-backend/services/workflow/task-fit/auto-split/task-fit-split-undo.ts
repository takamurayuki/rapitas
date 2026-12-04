/**
 * task-fit-split-undo
 *
 * Undoes a split by purpose that failed half-way (#1614): the follow-ups go
 * back out of auto-run and the task gets its whole criteria back. Not
 * responsible for filing (task-fit-split.ts).
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { writeTaskCriteria, type CriteriaWriteDb } from '../../../task/task-criteria-write';

const log = createLogger('task-fit-split-undo');

/**
 * NOTE: A failure after the criteria were narrowed (R2) would leave the task
 * without the moved purposes while some follow-ups already run. Put the task
 * back whole and every follow-up out of auto-run, so a retry resumes from the
 * markers and the answer path goes on with the full scope. Best effort: each
 * write is tried on its own.
 *
 * @param taskId - Task being split / 分割中のタスク
 * @param followUps - Follow-ups filed so far / 起票済みの後続
 * @param before - Criteria to restore, or null when not narrowed yet / 戻す完了条件
 * @returns True when the criteria were restored / 完了条件を戻せた場合 true
 */
export async function undoPartialSplit(
  taskId: number,
  followUps: number[],
  before: string[] | null,
): Promise<boolean> {
  for (const id of followUps) {
    await prisma.task
      .update({ where: { id }, data: { autoRunExcluded: true } })
      .catch((err: unknown) => log.warn({ err, id }, '[task-fit] could not exclude a follow-up'));
  }
  if (!before) return false;
  try {
    const written = await writeTaskCriteria(prisma as unknown as CriteriaWriteDb, {
      taskId,
      next: { acceptanceCriteria: before },
      actor: 'system:task-fit',
      reason: 'undo a failed split',
      keepWording: true,
    });
    return written.ok;
  } catch (err) {
    log.warn({ err, taskId }, '[task-fit] could not restore the criteria');
    return false;
  }
}
