/**
 * concern-review-order
 *
 * Makes the task of an independent-review finding wait for the earlier task made
 * from the same origin task and file, so the same fix is not written side by side.
 * Never drops, merges or suppresses a concern or task; only the start order changes.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { fileNameOfLocation } from './concern-location-file';
import { toConcernEntry, CONCERN_SELECT } from './concern-backlog-queries';
import type { ConcernEntry } from './concern-backlog-types';

const log = createLogger('memory:concern-review-order');

// NOTE: Literals mirror the filers in services/agents/verification/ (a protected path).
const REVIEW_SOURCES = new Set([
  'adversarial_review_out_of_criteria',
  'adversarial_review_follow_up',
]);

// A dependency is only satisfied by `done`, so waiting on any other finished task would never end.
const FINISHED_STATUSES = ['done', 'completed', 'failed', 'cancelled', 'archived'];

/**
 * Registers the newest unfinished earlier task of the same review origin and file
 * as a prerequisite. Failures are logged, never thrown: the task already exists.
 *
 * @param concern - Concern that was just converted / タスク化した懸念
 * @param taskId - Task created from it / 作成したタスクID
 */
export async function orderAfterSameReviewTask(
  concern: ConcernEntry,
  taskId: number,
): Promise<void> {
  const fileName = fileNameOfLocation(concern.location);
  if (!REVIEW_SOURCES.has(concern.source) || concern.originTaskId == null || !fileName) return;

  try {
    const rows = await prisma.knowledgeEntry.findMany({
      where: {
        sourceType: 'concern',
        taskId: concern.originTaskId,
        sourceId: { startsWith: 'task_' },
      },
      select: CONCERN_SELECT,
    });
    // Only older ids: every link then points backwards, so no cycle can form.
    const candidates = rows.map(toConcernEntry).flatMap((earlier) => {
      const id = earlier.createdTaskId;
      const sameOrigin =
        REVIEW_SOURCES.has(earlier.source) && fileNameOfLocation(earlier.location) === fileName;
      return sameOrigin && id != null && id < taskId ? [id] : [];
    });
    if (candidates.length === 0) return;

    const open = await prisma.task.findMany({
      where: { id: { in: candidates }, status: { notIn: FINISHED_STATUSES } },
      select: { id: true },
    });
    if (open.length === 0) return;
    const prerequisite = Math.max(...open.map((task) => task.id));

    // Dynamic: tests that mock only part of the database module would fail on a static import.
    const { setPrerequisites } = await import('../task/task-dependencies');
    const result = await setPrerequisites(taskId, [prerequisite]);
    if (!result.ok) {
      log.warn(
        { taskId, prerequisite, code: result.code },
        'Review-finding task order was refused',
      );
      return;
    }
    log.info({ taskId, prerequisite, fileName }, 'Review-finding task waits for the earlier one');
  } catch (err) {
    log.warn({ err, taskId, concernId: concern.id }, 'Failed to order review-finding task');
  }
}
