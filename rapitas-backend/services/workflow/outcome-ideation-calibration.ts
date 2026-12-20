/**
 * outcome-ideation-calibration
 *
 * Records what a backlog concern/idea predicted against what its task did. Not
 * responsible for the task-outcome event itself (outcome-telemetry).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { appendEvent } from '../memory/timeline';

const log = createLogger('workflow:outcome-telemetry');

/**
 * Record the ideation-vs-execution calibration event for a backlog-promoted
 * task: what the origin concern/idea PREDICTED (priority, confidence) against
 * what actually HAPPENED. No-op when the task has no backlog origin.
 *
 * @param taskId - Terminal task. / 終了タスク
 * @param finalStatus - Terminal status. / 最終状態
 * @param firstTrySuccess - Completed without repair bounces. / 一発成功か
 * @param troubleCount - Repair/bounce transition count. / 修復回数
 */
export async function recordIdeationCalibration(
  taskId: number,
  finalStatus: string,
  firstTrySuccess: boolean,
  troubleCount: number,
): Promise<void> {
  const origin = await prisma.knowledgeEntry
    .findFirst({
      where: {
        OR: [
          { sourceType: 'concern', sourceId: `task_${taskId}` },
          // A concern closed as "no change needed" keeps its origin task only in this tag.
          { sourceType: 'concern', tags: { contains: `"no-change-origin:${taskId}"` } },
          { sourceType: 'idea_box', sourceId: `used_task_${taskId}` },
        ],
      },
      select: { id: true, sourceType: true, confidence: true, tags: true },
    })
    .catch(() => null);
  if (!origin) return;

  const task = await prisma.task
    .findUnique({ where: { id: taskId }, select: { priority: true, themeId: true } })
    .catch(() => null);

  await appendEvent({
    eventType: 'ideation_calibration',
    actorType: 'system',
    payload: {
      taskId,
      themeId: task?.themeId ?? null,
      origin: origin.sourceType === 'concern' ? 'concern' : 'idea',
      entryId: origin.id,
      predictedPriority: task?.priority ?? null,
      predictedConfidence: origin.confidence,
      realizedStatus: finalStatus,
      firstTrySuccess,
      troubleCount,
    },
    correlationId: `task_${taskId}`,
  });
  log.info(
    { taskId, origin: origin.sourceType, entryId: origin.id, finalStatus, firstTrySuccess },
    '[telemetry] Ideation calibration recorded',
  );
}
