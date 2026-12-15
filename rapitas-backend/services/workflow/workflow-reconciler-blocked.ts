/**
 * workflow-reconciler-blocked
 *
 * Blocked-task heal passes around the blind retry (task 615). Order contract
 * within one reconciler cycle — do not re-order:
 *   1. correctBlockedByEvidence  — corrects PROVEN-successful blocked tasks to
 *      done (no re-run, no duplicate PR), removing them before the retry runs.
 *   2. healBlockedStatusDesync   — restores `status` to `todo` for tasks a
 *      human already pushed forward via `workflowStatus` (task 802) while
 *      `status` stayed `blocked`, BEFORE the blind retry sees them — this
 *      keeps the two passes' `status:'blocked'` candidate query mutually
 *      exclusive across one cycle instead of racing on the same rows.
 *   3. requeueBlockedTasks       — blind retry of the evidence-less remainder
 *      (workflow-reconciler-requeue, unchanged).
 *   4. escalateAbandonedBlocked  — one-shot escalation of what retry will NOT
 *      touch (awaiting_question / exhausted budget / retry cap / too old), so
 *      exclusion no longer means abandonment; when a task was ALREADY
 *      escalated in a prior cycle, this same pass instead checks whether the
 *      re-escalation interval has elapsed (task 703 — bounds how long a task
 *      can sit silently blocked past its first notification).
 * Not responsible for scheduling — called only from workflow-reconciler.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { recordTransition } from './transition-recorder';
import {
  classifyBlockedExclusion,
  EXPLICIT_RESUME_CAUSES,
  HUMAN_ADVANCED_WORKFLOW_STATUSES,
  resolveVerifyRepairLimit,
  VERIFY_NON_CONVERGENCE_CAUSE,
  VERIFICATION_UNVERIFIABLE_HOLD_CAUSE,
  MANUAL_CORRECTION_PENDING_CAUSE,
} from './blocked-task-policy';
import { resolveBlockedTaskEvidence } from './blocked-task-evidence';
import { loadResumeReleases } from './resume-condition';
import { escalationForPrRepeat } from './pr-failure-repeat';
import { escalateBlockedTask, reescalateIfOverdue } from './blocked-task-escalation';
import {
  findBlockedCandidates,
  hasLiveExecution,
  resolveCwdForTask,
} from './workflow-reconciler-blocked-candidates';

const log = createLogger('workflow-reconciler');

// NOTE: Pass 1 and the shared candidate helpers live in their own modules
// (file-size split); re-exported so existing imports keep working.
export {
  BLOCKED_EVIDENCE_DONE_CAUSE,
  correctBlockedByEvidence,
} from './workflow-reconciler-blocked-evidence';

/** Transition cause recorded when {@link healBlockedStatusDesync} restores `status`. */
export const STATUS_DESYNC_HEALED_CAUSE = 'status_desync_healed';

/**
 * Restores `Task.status` to `todo` for tasks a human already pushed forward
 * via `PUT /tasks/:id/status` (`workflowStatus`) while `status` stayed
 * `blocked` — the two fields are updated independently by that endpoint (task
 * 802: task #800 sat invisible to the auto-run scheduler for 45.1 min because
 * `status='blocked'` excludes a task from `selectNextTask` regardless of how
 * far `workflowStatus` has advanced).
 *
 * Only touches `status`; `workflowStatus` is left exactly as the human set
 * it — the human's forward progress is the thing being trusted here, not
 * discarded like {@link requeueBlockedTasks}'s blind full reset would.
 *
 * @param nowMs - Current time (ms). / 現在時刻
 * @returns Number of tasks healed this cycle. / 復旧件数
 */
export async function healBlockedStatusDesync(nowMs: number): Promise<number> {
  const tasks = await findBlockedCandidates(nowMs);
  const candidates = tasks.filter(
    (t): t is typeof t & { workflowStatus: string } =>
      t.workflowStatus != null && HUMAN_ADVANCED_WORKFLOW_STATUSES.includes(t.workflowStatus),
  );
  if (candidates.length === 0) return 0;

  let healed = 0;
  for (const t of candidates) {
    if (await hasLiveExecution(t.id)) continue;

    const lastBlocked = await prisma.workflowTransition
      .findFirst({
        where: { taskId: t.id, toStatus: 'blocked' },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      })
      .catch(() => null);
    // No 'blocked' transition on record at all — can't establish that a user
    // transition happened AFTER the block, so don't guess (fail closed).
    if (!lastBlocked) continue;

    const userAdvance = await prisma.workflowTransition
      .findFirst({
        where: {
          taskId: t.id,
          actor: 'user',
          cause: { in: [...EXPLICIT_RESUME_CAUSES] },
          toStatus: { not: 'blocked' },
          // A later task mutation may be an unrecorded re-block. Never let an
          // older resume record override it; equal timestamps are ambiguous.
          createdAt: {
            gt: new Date(Math.max(lastBlocked.createdAt.getTime(), t.updatedAt.getTime())),
          },
        },
        select: { id: true },
      })
      .catch(() => null);
    if (!userAdvance) continue;

    const updated = await prisma.task
      .updateMany({
        where: { id: t.id, status: 'blocked', updatedAt: t.updatedAt },
        data: { status: 'todo', updatedAt: new Date() },
      })
      .catch(() => ({ count: 0 }));
    if (updated.count !== 1) continue;
    await recordTransition({
      taskId: t.id,
      fromStatus: t.workflowStatus,
      toStatus: t.workflowStatus,
      actor: 'system',
      cause: STATUS_DESYNC_HEALED_CAUSE,
      metadata: { blockedAt: lastBlocked.createdAt.toISOString() },
    }).catch(() => {});
    healed++;
    log.info(
      { taskId: t.id, workflowStatus: t.workflowStatus },
      '[reconciler] Healed status/workflowStatus desync -> status: todo',
    );
  }
  return healed;
}

/**
 * One-shot escalation for blocked tasks the blind retry will not touch.
 * Skips tasks with success evidence (the correction pass owns those) and
 * tasks classified retryable (requeueBlockedTasks owns those — escalating
 * them too would duplicate handling, premortem #2). Everything else gets
 * exactly one escalation via escalateBlockedTask's permanent gate.
 *
 * @param nowMs - Current time (ms). / 現在時刻
 * @returns Number of tasks escalated this cycle. / エスカレーション件数
 */
export async function escalateAbandonedBlocked(nowMs: number): Promise<number> {
  const tasks = await findBlockedCandidates(nowMs);
  if (tasks.length === 0) return 0;

  const settings = (await prisma.userSettings.findFirst().catch(() => null)) as {
    verifyRepairLimit?: number | null;
  } | null;
  const verifyRepairLimit = resolveVerifyRepairLimit(settings);

  let escalated = 0;
  for (const t of tasks) {
    if (await hasLiveExecution(t.id)) continue;

    // Double safety: a success-evidence task belongs to the correction pass
    // (this cycle or the next) — never escalate a task that in fact succeeded.
    // Same cwd resolution as correctBlockedByEvidence's call so both passes
    // agree on a live re-verification within one cycle (see module header).
    const evidence = await resolveBlockedTaskEvidence(prisma, t.id, resolveCwdForTask(t));
    if (evidence.isSuccess) continue;

    // Mirror requeueBlockedTasks' budget accounting (count since last manual
    // retry) so classification cannot drift from what retry actually does.
    const lastRetry = await prisma.activityLog
      .findFirst({
        where: { taskId: t.id, action: 'task_retried' },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      })
      .catch(() => null);
    const repairs = await prisma.workflowTransition
      .count({
        where: {
          taskId: t.id,
          cause: 'verify_repair',
          ...(lastRetry ? { createdAt: { gt: lastRetry.createdAt } } : {}),
        },
      })
      .catch(() => 0);
    const attempts = await prisma.workflowTransition
      .count({ where: { taskId: t.id, cause: 'blocked_auto_retry' } })
      .catch(() => 0);

    // Unwindowed, mirroring requeueBlockedTasks' totalPrNotCreated (task
    // 713) — a full reset does not reset this count, so classification stays
    // in sync with what retry actually stopped attempting.
    const prNotCreatedCount = await prisma.workflowTransition
      .count({ where: { taskId: t.id, cause: 'verify_pr_not_created' } })
      .catch(() => 0);

    // Mirror requeueBlockedTasks' non-convergence skip (task 619, same window)
    // so the classifier sees exactly the signal retry acted on — a drift here
    // would double-handle or abandon the cutoff task.
    const nonConvergedCount = await prisma.workflowTransition
      .count({
        where: {
          taskId: t.id,
          cause: VERIFY_NON_CONVERGENCE_CAUSE,
          ...(lastRetry ? { createdAt: { gt: lastRetry.createdAt } } : {}),
        },
      })
      .catch(() => 0);

    // Mirror requeueBlockedTasks' unverifiable-hold skip (same window) so the
    // escalation copy tells the human to restore verification, not to split.
    const unverifiableHeldCount = await prisma.workflowTransition
      .count({
        where: {
          taskId: t.id,
          cause: VERIFICATION_UNVERIFIABLE_HOLD_CAUSE,
          ...(lastRetry ? { createdAt: { gt: lastRetry.createdAt } } : {}),
        },
      })
      .catch(() => 0);

    // Mirror requeueBlockedTasks' manual-correction-pending skip (same window,
    // task 873/948) so requeue and escalation stay in sync (module header).
    const manualCorrectionPendingCount = await prisma.workflowTransition
      .count({
        where: {
          taskId: t.id,
          cause: MANUAL_CORRECTION_PENDING_CAUSE,
          ...(lastRetry ? { createdAt: { gt: lastRetry.createdAt } } : {}),
        },
      })
      .catch(() => 0);

    // Task 1290: same evaluator requeueBlockedTasks uses, so a released reason is
    // retryable here too and is not escalated while retry owns it.
    const resumeReleases = await loadResumeReleases(
      prisma,
      { id: t.id, status: 'blocked', workflowStatus: t.workflowStatus },
      nowMs,
    );
    const classified = classifyBlockedExclusion({
      workflowStatus: t.workflowStatus,
      ageMs: nowMs - t.updatedAt.getTime(),
      repairs,
      verifyRepairLimit,
      attempts,
      nonConverged: nonConvergedCount > 0,
      unverifiableHeld: unverifiableHeldCount > 0,
      manualCorrectionPending: manualCorrectionPendingCount > 0,
      prNotCreatedCount,
      resumeReleases,
    });
    // Task 1862: requeue leaves a repeated PR failure alone, so it is raised here.
    const { classification, detail, options } = await escalationForPrRepeat(prisma, {
      taskId: t.id,
      classification: classified,
      prNotCreatedCount,
      releases: resumeReleases,
    });
    if (classification === 'retryable') continue; // requeueBlockedTasks owns it

    const did = await escalateBlockedTask(
      prisma,
      { id: t.id, title: t.title, themeId: t.themeId },
      classification,
      nowMs,
      detail,
      t.workflowStatus,
      ...options,
    );
    if (did) {
      escalated++;
      continue;
    }

    // Already escalated in a prior cycle — check whether it is overdue for a
    // periodic re-notification instead (task 703).
    const reescalated = await reescalateIfOverdue(
      prisma,
      { id: t.id, title: t.title, themeId: t.themeId },
      classification,
      nowMs,
      undefined,
      t.workflowStatus,
    );
    if (reescalated) escalated++;
  }
  return escalated;
}
