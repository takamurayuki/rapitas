/**
 * Report slow preparation stages and, when a limit is given, abandon a stage that never settles
 * by rejecting with WorkflowStageTimeoutError so the caller's finally blocks release their claims.
 */
import { createLogger } from '../../config/logger';
import { WorkflowStageTimeoutError } from './workflow-stage-limit';

const log = createLogger('workflow-stage-timing');

export async function observeWorkflowStage<T>(
  taskId: number,
  stage: string,
  operation: () => Promise<T>,
  limitMs?: number,
): Promise<T> {
  const startedAt = Date.now();
  let reported = false;
  const timer = setTimeout(() => {
    reported = true;
    log.warn(
      { taskId, stage, elapsedMs: Date.now() - startedAt },
      'Workflow preparation stage still pending',
    );
  }, 10000);
  let limitTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const running = operation();
    if (limitMs === undefined) return await running;
    // The abandoned operation may still reject later; swallow it so it is not unhandled.
    running.catch(() => {});
    const limit = new Promise<never>((_, reject) => {
      limitTimer = setTimeout(() => {
        const elapsedMs = Date.now() - startedAt;
        log.error(
          { taskId, stage, elapsedMs, limitMs },
          'Workflow preparation stage exceeded limit',
        );
        reject(new WorkflowStageTimeoutError(taskId, stage, elapsedMs, limitMs));
      }, limitMs);
    });
    return await Promise.race([running, limit]);
  } finally {
    clearTimeout(timer);
    clearTimeout(limitTimer);
    // The slow stage was already warned about; its end is the follow-up.
    if (reported)
      log.info(
        { taskId, stage, elapsedMs: Date.now() - startedAt },
        'Workflow preparation stage settled',
      );
  }
}
