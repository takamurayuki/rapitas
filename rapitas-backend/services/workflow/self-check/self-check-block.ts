/**
 * self-check-block
 *
 * Fail-closed stop for the implementer's handoff (task 1583, verification
 * round 1 F1 and plan review 3). When the hold cannot be evaluated or
 * applied, the verifier must still not start: the runner treats
 * `in_progress` as "verifying" and re-reads it every pass, so the task's
 * running queue item is released (the runner withdraws on isItemStillOwned)
 * and the task is blocked with a recorded cause — the same shape as a failed
 * CI-repair publication (ci-repair-publish.ts). Every step is tried on its
 * own; nothing here throws.
 */
import { createLogger } from '../../../config/logger';
import type { RecordTransitionInput } from '../transition-recorder';

const log = createLogger('workflow:self-check');

/** Transition cause recorded when the handoff could not be decided. */
export const SELF_CHECK_UNAVAILABLE_CAUSE = 'self_check_unavailable';

/** Where the handoff failed. */
export type FailClosedStage = 'evaluate' | 'hold' | 'postprocess';

/** Collaborators; the defaults hit the DB, tests swap them. */
export interface FailClosedDeps {
  readWorkflowStatus(taskId: number): Promise<string | null>;
  record(input: RecordTransitionInput): Promise<void>;
  releaseQueueItem(taskId: number, stage: FailClosedStage): Promise<void>;
  /** Conditional blocked write with its reason (re-reads updatedAt each call). */
  block(taskId: number, reason: string): Promise<void>;
}

/** Production collaborators (lazy imports keep this module out of test graphs). */
export async function defaultFailClosedDeps(): Promise<FailClosedDeps> {
  const [{ prisma }, recorder, blocked] = await Promise.all([
    import('../../../config'),
    import('../transition-recorder'),
    import('../blocked-task-write'),
  ]);
  return {
    readWorkflowStatus: async (id) =>
      (await prisma.task.findUnique({ where: { id }, select: { workflowStatus: true } }))
        ?.workflowStatus ?? null,
    record: (input) => recorder.recordTransition(input),
    // NOTE: `failed`, not `cancelled` — cancelled means a stop and must stay distinguishable.
    releaseQueueItem: async (taskId, stage) => {
      await prisma.workflowQueueItem.updateMany({
        where: { taskId, status: 'running' },
        data: {
          status: 'failed',
          errorMessage: `${SELF_CHECK_UNAVAILABLE_CAUSE}: ${stage}`,
          completedAt: new Date(),
        },
      });
    },
    // Completes the row failClosedHandoff recorded just before.
    block: async (id, reason) => {
      await blocked.writeBlockedTaskWithReason(prisma, {
        taskId: id,
        cause: SELF_CHECK_UNAVAILABLE_CAUSE,
        alreadyRecordedCause: SELF_CHECK_UNAVAILABLE_CAUSE,
        reason,
        actor: 'system',
        phase: 'implement',
        source: 'self-check-block',
      });
    },
  };
}

/**
 * Stop the handoff when it could not be decided. Never throws.
 *
 * @param taskId - Task whose implementer just finished / 実装担当が終わったタスク
 * @param stage - Where the handoff failed / 失敗した段階
 * @param err - The error that stopped it / 失敗の原因
 * @param injected - Deps override (tests) / 依存の差し替え
 */
export async function failClosedHandoff(
  taskId: number,
  stage: FailClosedStage,
  err: unknown,
  injected?: FailClosedDeps,
): Promise<void> {
  let d: FailClosedDeps;
  try {
    d = injected ?? (await defaultFailClosedDeps());
  } catch (loadErr) {
    log.error({ err: loadErr, taskId, stage }, '[self-check] fail-closed deps unavailable');
    return;
  }
  const error = (err instanceof Error ? err.message : String(err)).slice(0, 400);
  // 1. Re-read. A throw is `unknown`, not a reason to return (review 3).
  let status: string | null | 'unknown' = 'unknown';
  try {
    status = await d.readWorkflowStatus(taskId);
  } catch (readErr) {
    log.warn({ err: readErr, taskId, stage }, '[self-check] status re-read failed');
  }
  // 2. A stop or another path moved the task: do not overwrite it with blocked.
  if (status !== 'in_progress' && status !== 'unknown') {
    log.info({ taskId, stage, status }, '[self-check] status moved — nothing to fail closed');
    return;
  }
  // 3. Record why (best effort).
  try {
    await d.record({
      taskId,
      fromStatus: status === 'unknown' ? null : status,
      toStatus: 'in_progress',
      actor: 'system',
      cause: SELF_CHECK_UNAVAILABLE_CAUSE,
      metadata: { stage, error, statusReadFailed: status === 'unknown' },
      invariantViolation: true,
      invariantMessage: `self-check handoff could not be decided (${stage}); verifier not started`,
    });
  } catch (recErr) {
    log.warn({ err: recErr, taskId, stage }, '[self-check] could not record the stop');
  }
  // 4. Release first: the runner withdraws on its next isItemStillOwned check.
  try {
    await d.releaseQueueItem(taskId, stage);
  } catch (relErr) {
    log.warn({ err: relErr, taskId, stage }, '[self-check] could not release the queue item');
  }
  // 5. Block; a lost updatedAt CAS is retried once (block re-reads the row).
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await d.block(taskId, `実装の引き渡しを判定できないため停止しました（${stage}）`);
      break;
    } catch (blockErr) {
      log.warn({ err: blockErr, taskId, stage, attempt }, '[self-check] could not write blocked');
    }
  }
  log.warn({ taskId, stage, error }, '[self-check] handoff failed closed — verifier not started');
}
