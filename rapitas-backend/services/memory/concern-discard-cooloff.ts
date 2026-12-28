/**
 * concern-discard-cooloff
 *
 * Decides whether a concern's finished follow-up task was discarded (cancelled
 * or deleted) recently enough that the same concern must not be filed again.
 * Does not decide about tasks still in flight, nor about security concerns.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';

const DISCARD_COOLOFF_DAYS = 14;
const DISCARD_COOLOFF_MS = DISCARD_COOLOFF_DAYS * 24 * 60 * 60 * 1000;

const log = createLogger('memory:concern-discard-cooloff');

const isWithinCooloff = (discardedAt: Date): boolean =>
  Date.now() - discardedAt.getTime() < DISCARD_COOLOFF_MS;

/** True when the trashed task had finished its work before it was deleted. */
function wasFinishedBeforeDeletion(snapshotJson: string): boolean {
  try {
    const snapshot = JSON.parse(snapshotJson) as { task?: { status?: unknown } } | null;
    const status = snapshot?.task?.status;
    return status === 'done' || status === 'completed';
  } catch {
    // An unreadable snapshot is no proof of a fix, so the deletion still counts.
    return false;
  }
}

/**
 * Whether a finished follow-up task was discarded within the cool-off window.
 * Completed tasks swept into the trash by cleanup do not count as discarded.
 *
 * @param taskId - Follow-up task id / 後続タスクのID
 * @param task - The task row, or null when it no longer exists / タスク行、削除済みなら null
 * @returns true when the concern must not be filed again yet; false also when the trash cannot be read / 起票し直さないなら true（ゴミ箱が読めなければ false）
 */
export async function isDiscardedTaskCoolingOff(
  taskId: number,
  task: { status: string; updatedAt: Date } | null,
): Promise<boolean> {
  if (task) return task.status === 'cancelled' && isWithinCooloff(task.updatedAt);
  try {
    const trashed = await prisma.deletedTask.findFirst({
      where: { originalTaskId: taskId, restoredAt: null },
      orderBy: { deletedAt: 'desc' },
      select: { deletedAt: true, snapshotJson: true },
    });
    if (!trashed || wasFinishedBeforeDeletion(trashed.snapshotJson)) return false;
    return isWithinCooloff(trashed.deletedAt);
  } catch (err) {
    // Filing again is the safer failure: a concern must not vanish silently.
    log.warn({ err, taskId }, '[concern-backlog] Could not read the trash — filing as usual');
    return false;
  }
}
