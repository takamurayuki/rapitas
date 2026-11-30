/**
 * blocked-retry-exclusions
 *
 * Which blocked tasks the automatic retry must leave blocked: exhausted verify-repair, a
 * non-convergence cut-off, an unverifiable hold or a pending manual correction. Not
 * responsible for retrying — see requeue-blocked-tasks.ts.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import {
  VERIFY_NON_CONVERGENCE_CAUSE,
  VERIFICATION_UNVERIFIABLE_HOLD_CAUSE,
  MANUAL_CORRECTION_PENDING_CAUSE,
} from '../blocked-task-policy';
import type { loadResumeReleases } from '../resume-condition';

const log = createLogger('workflow-reconciler');

/**
 * Whether a blocked task is excluded from the automatic retry.
 *
 * @param taskId - Blocked task. / 対象タスクID
 * @param releases - Reasons released by an approved resume condition. / 解除済みの理由
 * @param verifyRepairLimit - Repair budget. / 修復の上限回数
 * @param lastRetry - Last manual retry, which restarts the counts. / 直近の手動再試行
 * @returns True when it must stay blocked. / blocked のままにするなら true
 */
export async function isExcludedFromBlockedRetry(
  taskId: number,
  releases: Awaited<ReturnType<typeof loadResumeReleases>>,
  verifyRepairLimit: number,
  lastRetry: { createdAt: Date } | null,
): Promise<boolean> {
  // Skip tasks that exhausted verify-repair — re-running repeats the same
  // failing implement→verify cycle (the task is too hard, needs splitting, not
  // blind retry). Count since the last manual retry so a user re-try grants a
  // fresh budget (mirrors verify-self-repair's countPriorRepairs).
  const repairs = await prisma.workflowTransition
    .count({
      where: {
        taskId,
        cause: 'verify_repair',
        ...(lastRetry ? { createdAt: { gt: lastRetry.createdAt } } : {}),
      },
    })
    .catch(() => 0);
  if (repairs >= verifyRepairLimit && !releases.includes('verify_repair_exhausted')) {
    log.info(
      { taskId, repairs, verifyRepairLimit },
      '[reconciler] Blocked task exhausted verify-repair — leaving blocked (needs split/manual), not auto-retrying',
    );
    return true;
  }

  // Skip tasks CUT OFF for non-convergence (task 619): the same acceptance
  // criterion was flagged by 2+ repair bounces, so a blind retry would just
  // replay the treading-water loop and re-trigger the same cutoff. Same
  // window as the repair budget (reset by a manual retry).
  const nonConverged = await prisma.workflowTransition
    .count({
      where: {
        taskId,
        cause: VERIFY_NON_CONVERGENCE_CAUSE,
        ...(lastRetry ? { createdAt: { gt: lastRetry.createdAt } } : {}),
      },
    })
    .catch(() => 0);
  if (nonConverged > 0 && !releases.includes('verify_no_convergence')) {
    log.info(
      { taskId, nonConverged },
      '[reconciler] Blocked task was cut off for non-convergence — leaving blocked (needs split/spec revision), not auto-retrying',
    );
    return true;
  }

  // Skip tasks HELD because verification could not run (2026-09-13, task
  // 912): the hold is an infrastructure state a full reset cannot change —
  // it would only re-dispatch an implementer into the same UNVERIFIED gate.
  // Same window as the repair budget: a manual retry re-admits the task.
  const unverifiableHeld = await prisma.workflowTransition
    .count({
      where: {
        taskId,
        cause: VERIFICATION_UNVERIFIABLE_HOLD_CAUSE,
        ...(lastRetry ? { createdAt: { gt: lastRetry.createdAt } } : {}),
      },
    })
    .catch(() => 0);
  if (unverifiableHeld > 0) {
    log.info(
      { taskId, unverifiableHeld },
      '[reconciler] Blocked task is held as unverifiable — leaving blocked (restore verification / manual retry), not auto-retrying',
    );
    return true;
  }

  // Skip tasks whose blocked status was set by a manual/system correction
  // determining the landed PR did NOT merge (task 873/948): a blind reset
  // would discard that determination and either re-run stale work or race
  // the follow-up task it spawned. Same window as the repair budget (a
  // manual retry re-admits the task).
  const manualCorrectionPending = await prisma.workflowTransition
    .count({
      where: {
        taskId,
        cause: MANUAL_CORRECTION_PENDING_CAUSE,
        ...(lastRetry ? { createdAt: { gt: lastRetry.createdAt } } : {}),
      },
    })
    .catch(() => 0);
  if (manualCorrectionPending > 0) {
    log.info(
      { taskId, manualCorrectionPending },
      '[reconciler] Blocked task has a pending manual correction (PR did not land) — leaving blocked, not auto-retrying',
    );
    return true;
  }

  return false;
}
