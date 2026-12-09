/**
 * override-hold-guard
 *
 * The write of an ineligible-verifier hold (review-hold.ts is its only caller):
 * an inquiry never re-parks a task a person resolved after it started, nor one
 * an override already took over (task 1845). Not responsible for judging the
 * verifier: a refused write still leaves completion refused.
 */
import type { Prisma } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { isOverrideAwaitingVerifierRun } from './override-publish-claim';
import type { ResolutionBaseline } from './resolution-baseline';

const log = createLogger('workflow:override-hold-guard');

/** Transition cause recording why an inquiry's hold was not written. */
export const VERIFIER_HOLD_REFUSED_CAUSE = 'verifier_eligibility_hold_refused';

/** The override publication's own inquiry: the claim and its own override do not stop it. */
const OVERRIDE_PUBLISH_SOURCE = 'override_publish';

type Refusal =
  | 'baseline_unreadable'
  | 'deferral_unreadable'
  | 'override_publish_waiting'
  | 'overridden'
  | 'resolved_after_inquiry_start';

async function latestId(taskId: number, cause: string): Promise<number> {
  const { prisma } = await import('../../../../config/database');
  const row = await prisma.workflowTransition.findFirst({
    where: { taskId, cause },
    orderBy: { id: 'desc' },
    select: { id: true },
  });
  return row?.id ?? 0;
}

/**
 * Keep a refusal on record so it is not silently dropped. `overridden` is only
 * logged: tick-driven paths ask again every minute after an override.
 */
async function refuse(
  taskId: number,
  source: string,
  fromStatus: string,
  reason: Refusal,
): Promise<{ count: number }> {
  log.info({ taskId, source, reason }, '[override-hold-guard] Verifier hold not written');
  if (reason !== 'overridden') {
    const { recordTransition } = await import('../../transition-recorder');
    await recordTransition({
      taskId,
      fromStatus,
      toStatus: fromStatus,
      actor: 'system',
      cause: VERIFIER_HOLD_REFUSED_CAUSE,
      phase: 'verify',
      metadata: { source, reason },
    }).catch(() => {});
  }
  return { count: 0 };
}

/**
 * Write the hold unless a person's decision outranks the inquiry. The decisive
 * condition — no resolution record newer than the baseline — is part of the
 * UPDATE itself, so nothing can land between the check and the write.
 *
 * @param p.taskId - Task about to be held / 保留しようとしているタスク
 * @param p.source - Who is writing / 書き込み元
 * @param p.fromStatus - Status the caller evaluated, for the record / 評価時の状態
 * @param p.baseline - Newest resolution when the inquiry started / 照会開始時の解消記録
 * @param p.write - Conditional update plus hold record; `unresolved` joins its where clause / 条件付き更新と保留記録
 * @returns The write's count; 0 when refused or failed / 更新件数（拒否・失敗なら 0）
 */
export async function writeEligibilityHold(p: {
  taskId: number;
  source: string;
  fromStatus: string;
  baseline: ResolutionBaseline;
  write: (
    tx: Pick<Prisma.TransactionClient, 'task' | 'workflowTransition'>,
    unresolved: Prisma.TaskWhereInput,
  ) => Promise<{ count: number }>;
}): Promise<{ count: number }> {
  const { taskId, source, fromStatus, baseline } = p;
  const stop = (reason: Refusal) => refuse(taskId, source, fromStatus, reason);
  if (!baseline.readable) return stop('baseline_unreadable');
  const own = source === OVERRIDE_PUBLISH_SOURCE;
  const { prisma } = await import('../../../../config/database');
  const { REVIEW_HOLD_RESOLVED_CAUSE } = await import('../../review-hold-state');
  if (!own && baseline.action === 'override') {
    const { VERIFIER_ELIGIBILITY_DEFERRED_CAUSE } =
      await import('../../verifier-eligibility-deferral');
    const deferred = await latestId(taskId, VERIFIER_ELIGIBILITY_DEFERRED_CAUSE).catch(() => null);
    if (deferred === null) return stop('deferral_unreadable');
    if (deferred > 0 && baseline.resolvedId > deferred) return stop('overridden');
  }
  let waiting = false;
  const written = await prisma
    .$transaction(
      async (tx) => {
        // NOTE: No await between this in-memory check and the update. It covers
        // the gap in which an override is claimed but not yet recorded.
        waiting = !own && isOverrideAwaitingVerifierRun(taskId);
        if (waiting) return { count: 0 };
        return p.write(tx, {
          workflowTransitions: {
            none: { cause: REVIEW_HOLD_RESOLVED_CAUSE, id: { gt: baseline.resolvedId } },
          },
        });
      },
      { isolationLevel: 'Serializable' },
    )
    .catch((err: unknown) => {
      log.warn({ err, taskId, source }, '[override-hold-guard] Hold write failed');
      return { count: 0 };
    });
  if (written.count > 0) return written;
  if (waiting) return stop('override_publish_waiting');
  // Tell a newer resolution apart from an ordinary CAS miss.
  const resolved = await latestId(taskId, REVIEW_HOLD_RESOLVED_CAUSE).catch(() => null);
  return resolved !== null && resolved > baseline.resolvedId
    ? stop('resolved_after_inquiry_start')
    : written;
}
