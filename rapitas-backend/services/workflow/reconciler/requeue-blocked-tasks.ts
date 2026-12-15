/**
 * requeue-blocked-tasks
 *
 * Bounded automatic retry of blocked tasks in armed themes. Split out of
 * workflow-reconciler-requeue.ts (file-size limit); behaviour unchanged.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { recordTransition } from '../transition-recorder';
import { restoreBlockedUnstartedTask } from '../blocked-unstarted-restore';
import { completeWithRecord } from '../../notes/deliverables/deliverable-completion';
import { resetBlockedTaskForRetry } from '../blocked-retry-dispatch';
import { settleStrandedRetryDrafts } from '../blocked-retry-handoff';
// NOTE: Thresholds live in blocked-task-policy (task 615) so the evidence /
// escalation passes share the same constants — behavior here is unchanged.
import {
  BLOCKED_RETRY_SETTLE_MS,
  MAX_ORPHAN_REQUEUE_AGE_MS,
  MAX_BLOCKED_RETRY,
  MAX_PR_RECOVERY_ATTEMPTS,
  resolveVerifyRepairLimit,
  PR_RETRY_LIGHTWEIGHT_CAUSE,
} from '../blocked-task-policy';
import { loadResumeReleases, sweepResumeConditions } from '../resume-condition';
import { hasLiveExecution } from '../workflow-reconciler-undispatchable';
import { isExcludedFromBlockedRetry } from './blocked-retry-exclusions';
import { readPrFailureRepeat } from '../pr-failure-repeat';

const log = createLogger('workflow-reconciler');

/**
 * Self-healing for the perpetual loop: auto-retry BLOCKED auto-created tasks so
 * a since-fixed bug no longer strands them holding the backlog-promotion cap.
 * Bounded by MAX_BLOCKED_RETRY; armed themes only (a user STOP is respected),
 * after a settle delay. Resets to 'todo' + workflowStatus 'draft' (research/
 * plan are reused via isReusableArtifact, so the re-run is cheap).
 *
 * @param nowMs - Current time (ms). / 現在時刻
 * @returns Number of tasks retried. / 再試行数
 */
export async function requeueBlockedTasks(nowMs: number): Promise<number> {
  const settleBefore = new Date(nowMs - BLOCKED_RETRY_SETTLE_MS);
  const notOlderThan = new Date(nowMs - MAX_ORPHAN_REQUEUE_AGE_MS);

  // Task 1290: materialize expired / state-changed resume conditions first (never throws).
  await sweepResumeConditions(prisma, nowMs);

  // Respect user stops: only retry blocked tasks in themes that are still armed.
  const armed = await prisma.themeAutoRun
    .findMany({ where: { enabled: true, status: 'running' }, select: { themeId: true } })
    .catch(() => [] as { themeId: number }[]);
  const armedThemeIds = armed.map((a) => a.themeId);
  if (armedThemeIds.length === 0) {
    // Stranded drafts must settle even with no armed theme (themeId-less ones hand off).
    await settleStrandedRetryDrafts(prisma, nowMs);
    return 0;
  }

  // The verify->implement repair budget: a task that EXHAUSTED it needs
  // splitting / human attention, not auto-retry (re-queuing repeats the same
  // doomed cycle). Read via cast (column pending client regen).
  const settings = (await prisma.userSettings.findFirst().catch(() => null)) as {
    verifyRepairLimit?: number | null;
  } | null;
  const verifyRepairLimit = resolveVerifyRepairLimit(settings);

  const tasks = await prisma.task
    .findMany({
      where: {
        status: 'blocked',
        parentId: null,
        themeId: { in: armedThemeIds },
        // halted tasks stay excluded until explicitly resumed (mirrors auto-run-advance-select).
        haltReason: null,
        // An operator-excluded task stays blocked for their decision (task 1554 was retried after exclusion).
        autoRunExcluded: false,
        updatedAt: { lt: settleBefore, gt: notOlderThan },
      },
      select: { id: true, workflowStatus: true, themeId: true },
    })
    .catch(() => [] as { id: number; workflowStatus: string | null; themeId: number | null }[]);

  let retried = 0;
  for (const t of tasks) {
    // A live agent means it's not really stuck — skip.
    if (await hasLiveExecution(t.id)) continue;

    // Skip tasks PAUSED for the USER's answer. A blocked task whose workflowStatus
    // is 'awaiting_question' is not "stuck-blocked" — it is waiting for human input.
    // Auto-retrying it resets the workflow to draft, DESTROYS the pending question,
    // re-raises it, and loops (intake_question → blocked_auto_retry → intake_question
    // …, observed: task 363). It resumes via the answer-question endpoint, never a
    // blind retry — so leave it paused.
    if (t.workflowStatus === 'awaiting_question') continue;

    // Task 1290: reasons an approved, unexpired resume condition releases. Shared
    // with the escalation classifier (same evaluator) so the two cannot drift.
    const releases = await loadResumeReleases(
      prisma,
      { id: t.id, status: 'blocked', workflowStatus: t.workflowStatus },
      nowMs,
    );

    // Count windows restart at the last manual retry, which grants a fresh budget.
    const lastRetry = await prisma.activityLog
      .findFirst({
        where: { taskId: t.id, action: 'task_retried' },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      })
      .catch(() => null);
    if (await isExcludedFromBlockedRetry(t.id, releases, verifyRepairLimit, lastRetry)) continue;

    // PR-creation-recovery exhaustion (task 713): unwindowed, so a full reset
    // does not reset this count — the PR-creation failure pattern persists
    // across resets even though the implementation gets discarded. Checked
    // BEFORE the lightweight retry below so an exhausted task stops
    // attempting PR creation entirely (matches classifyBlockedExclusion's
    // pr_recovery_exhausted, which then escalates it on the next pass).
    const totalPrNotCreated = await prisma.workflowTransition
      .count({ where: { taskId: t.id, cause: 'verify_pr_not_created' } })
      .catch(() => 0);
    if (
      totalPrNotCreated >= MAX_PR_RECOVERY_ATTEMPTS &&
      !releases.includes('pr_recovery_exhausted')
    ) {
      log.info(
        { taskId: t.id, totalPrNotCreated },
        '[reconciler] Blocked task exhausted PR-creation recovery — leaving blocked for escalation, not auto-retrying',
      );
      continue;
    }

    // Lightweight PR-only recovery (task 673/681): before the full reset
    // below discards an already-completed implementation, try ONE lightweight
    // PR retry for a task blocked purely by a failed PR-creation attempt.
    // Runs BEFORE the attempts/MAX_BLOCKED_RETRY check so it never consumes
    // that (full-reset) budget, and still applies once that budget is
    // exhausted — an exhausted full-reset budget says nothing about whether
    // the PR-only path was ever tried. Gated to exactly one attempt per
    // window via the PR_RETRY_LIGHTWEIGHT_CAUSE count.
    const prNotCreated = await prisma.workflowTransition
      .count({
        where: {
          taskId: t.id,
          cause: 'verify_pr_not_created',
          ...(lastRetry ? { createdAt: { gt: lastRetry.createdAt } } : {}),
        },
      })
      .catch(() => 0);
    if (prNotCreated > 0) {
      // Task 1862: the same reason again (or an unreadable history) gets neither a
      // retry nor a reset; the escalation pass raises it with the reason.
      const sameReason = async () =>
        !releases.includes('pr_recovery_exhausted') &&
        (await readPrFailureRepeat(prisma, t.id)).verdict !== 'none';
      if (await sameReason()) continue;
      const lightweightAttempted = await prisma.workflowTransition
        .count({
          where: {
            taskId: t.id,
            cause: PR_RETRY_LIGHTWEIGHT_CAUSE,
            ...(lastRetry ? { createdAt: { gt: lastRetry.createdAt } } : {}),
          },
        })
        .catch(() => 0);
      if (lightweightAttempted === 0) {
        const { attemptPrOnlyRecovery } = await import('../blocked-pr-retry-recovery');
        const outcome = await attemptPrOnlyRecovery(t.id).catch((err) => {
          log.warn({ err, taskId: t.id }, '[reconciler] Lightweight PR retry threw');
          return 'failed' as const;
        });
        if (outcome === 'held' || outcome === 'completed') {
          retried++;
          log.info(
            { taskId: t.id, outcome },
            '[reconciler] Lightweight PR retry recovered blocked task (no full reset)',
          );
          continue;
        }
        // 'declined_stopped' (theme/task stopped) and 'cas_lost' (row already
        // moved on concurrently) must NOT fall through to the blind full reset
        // below — resetting either would re-dispatch a brand-new execution,
        // which is exactly the post-stop automatic action AGENTS.md forbids, or
        // would overwrite whatever state the row concurrently moved to (task
        // 895 verifier finding, 2nd repair round). Only a genuine 'failed'
        // (real PR-creation failure) may fall back; 'verifier_unconfirmed' (awaiting a human) is left too.
        if (outcome !== 'failed') {
          log.info(
            { taskId: t.id, outcome },
            '[reconciler] Lightweight PR retry declined (stop-derived or concurrent state change) — leaving blocked untouched, not falling through to full reset',
          );
          continue;
        }
        if (await sameReason()) continue;
      }
    }

    // NOTE (task 1125): a blocked task whose workflow already COMPLETED (after the PR-only recovery above, which keeps priority) was blocked by a
    // misapplied hang backstop (#1114: completed → blocked while the backend was down), not by
    // a failed run. A draft reset would re-run merged work and strand the task as an
    // un-queued non-terminal row. Restore the settled status; workflowStatus and history stay.
    if (t.workflowStatus === 'completed') {
      // Notes stage 1: restored with its deliverable record (mode reconciler_restore).
      await completeWithRecord(prisma as never, t.id, 'reconciler_restore', async (db, at) => {
        await db.task.update({ where: { id: t.id }, data: { status: 'done', updatedAt: at } });
        return { count: 1 };
      }).catch(() => false);
      await recordTransition({
        taskId: t.id,
        fromStatus: 'completed',
        toStatus: 'completed',
        actor: 'system',
        cause: 'blocked_settled_restore',
        metadata: { reason: 'blocked_task_workflow_already_completed' },
      }).catch(() => {});
      retried++;
      log.info(
        { taskId: t.id },
        '[reconciler] Blocked task had a completed workflow — restored status=done, no draft reset',
      );
      continue;
    }

    // Task 1166: a backstop block on a task that never executed was slot
    // starvation, not a failed run — keep workflowStatus instead of draft-resetting.
    const unstarted = await restoreBlockedUnstartedTask(prisma, t);
    if (unstarted !== 'not_applicable') {
      if (unstarted === 'restored') retried++;
      continue;
    }

    const attempts = await prisma.workflowTransition
      .count({ where: { taskId: t.id, cause: 'blocked_auto_retry' } })
      .catch(() => 0);
    if (attempts >= MAX_BLOCKED_RETRY && !releases.includes('retry_cap_exhausted')) continue;

    // NOTE (task 1238): the bare draft reset left no execution and no queue item;
    // resetBlockedTaskForRetry also attempts re-dispatch and records why it did not take.
    await resetBlockedTaskForRetry(prisma, t, attempts + 1, {}, releases);
    retried++;
  }
  // NOTE (task 1262): drafts whose post-reset re-dispatch failed have no other owner;
  // not added to `retried` — this is outside the MAX_BLOCKED_RETRY budget.
  await settleStrandedRetryDrafts(prisma, nowMs);
  return retried;
}
