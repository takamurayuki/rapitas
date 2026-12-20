/**
 * completion-outcome
 *
 * The one entrance for "a task just completed": records its outcome (and with
 * it the knowledge reinforcement) once per task. Not responsible for deciding
 * completion, nor for `blocked` outcomes (save-pipeline records those).
 */
import { createLogger } from '../../config/logger';

const log = createLogger('workflow:completion-outcome');

// Held until the recorder returns: the existing-row check alone would let a
// second call in before the first one has written its event.
const inFlight = new Set<number>();

/**
 * Record a completed task's outcome unless one is already recorded. Never
 * rejects — evaluation must not stop a completion; callers do not await it.
 *
 * @param taskId - The completed task / 完了したタスク
 * @param completionDb - Client the completion was written with; a different one
 *   than the app's is ignored / 完了を書いたクライアント（アプリの DB 以外は対象外）
 */
export async function recordCompletionOutcome(
  taskId: number,
  completionDb?: unknown,
): Promise<void> {
  if (inFlight.has(taskId)) return;
  inFlight.add(taskId);
  try {
    // Lazy, so importers of the completion paths do not pull in the database.
    const { prisma } = await import('../../config/database');
    // The recorder reads and writes the app DB; a completion written elsewhere
    // (a temporary test database) must not reach it.
    if (completionDb !== undefined && completionDb !== prisma) return;
    // A failed lookup throws to the catch below: skipping beats counting twice.
    const recorded = await prisma.timelineEvent.findFirst({
      where: {
        eventType: 'task_outcome',
        correlationId: `task_${taskId}`,
        payload: { contains: '"finalStatus":"completed"' },
      },
      select: { id: true },
    });
    if (recorded) return;
    const { recordTaskOutcome } = await import('./outcome-telemetry');
    await recordTaskOutcome(taskId, 'completed');
  } catch (err) {
    log.warn({ err, taskId }, '[completion-outcome] Failed to record the completion outcome');
  } finally {
    inFlight.delete(taskId);
  }
}
