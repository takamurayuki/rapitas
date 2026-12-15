/**
 * head-selection-outcome
 *
 * What the head selection does after deciding: the all_done/all_blocked idle
 * path with its gated backlog refill (task 784), the reset of a re-run task's
 * stale terminal workflowStatus, and the head's skip list. Moved out of
 * auto-run-advance-select.ts (file-size limit, task 1673). Not responsible
 * for choosing the task.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { promoteBacklogForTheme } from '../backlog-task-promoter';
import { maybeRestartForUpdate } from '../dev-restart-on-dry';
import { logCycleEvent } from '../../../observability';
import {
  getIdleStopMinutes,
  getSelfRefillWindowStart,
  isWithinSelfRefillWindow,
  shouldRefillBacklogNow,
  markSelfRefillSucceeded,
} from '../auto-run-idle-timer';
import { notifyAllDone, notifyAllBlocked, notifyHeldTasks } from '../auto-run-notifications';
import { countHeldTasks, formatHeldTasks } from '../auto-run-held-tasks';
import { countEscalatedBlocked } from '../../blocked-task-escalation';
import { broadcastAutoRunUpdateImpl } from '../auto-run-lifecycle';
import { recordTransition } from '../../transition-recorder';
import { hasDecisionParkedWork } from '../parallel/decision-wait';
import { detachedPostSaveTaskIds } from '../../verify-post-save-wait';

const log = createLogger('theme-auto-run-scheduler');

/**
 * Tasks the head selection never picks this tick: blocked ones, ones still
 * publishing after a post-save release (task 1803), and ones
 * halted by the iteration budget (task 881) — a halt carries a haltReason but
 * is NOT necessarily 'blocked' (an automatic budget decision, distinct from
 * the blocked-task lifecycle). No resume-condition evaluation here:
 * re-selection stays excluded until haltReason is cleared on manual resume.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @returns Ids to skip (blocked first, then halted) / 除外するタスクID
 */
export async function collectHeadSkipIds(prisma: PrismaClient, themeId: number): Promise<number[]> {
  const blockedTasks = await prisma.task.findMany({
    where: { themeId, status: 'blocked' },
    select: { id: true },
  });
  const haltedTasks = await prisma.task.findMany({
    where: { themeId, haltReason: { not: null } },
    select: { id: true },
  });
  // Task 1803: a task whose released run is still publishing must not be started again.
  return [
    ...blockedTasks.map((t) => t.id),
    ...haltedTasks.map((t) => t.id),
    ...detachedPostSaveTaskIds(),
  ];
}

/**
 * A re-run (a 'todo' task whose workflowStatus is a stale terminal state from
 * a prior run) has no forward transition from verify_done/completed — reset
 * it to 'draft' so the workflow actually re-runs (research/plan are reused
 * via isReusableArtifact, so this is cheap). Without this the task would be
 * dequeued and immediately fail "cannot advance from verify_done".
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - The task just selected / 選定したタスク
 */
export async function resetStaleTerminalStatus(
  prisma: PrismaClient,
  taskId: number,
): Promise<void> {
  const picked = await prisma.task
    .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
    .catch(() => null);
  if (picked?.workflowStatus !== 'verify_done' && picked?.workflowStatus !== 'completed') return;
  const fromStatus = picked.workflowStatus;
  await prisma.task
    .update({ where: { id: taskId }, data: { workflowStatus: 'draft' } })
    .catch(() => {});
  // NOTE (task 755): this reset used to skip recordTransition, leaving no
  // audit trail for how the task got back to draft — the same shape every
  // other reconciler reset (blocked_auto_retry, reconciler_reset_undispatchable)
  // already records. Not added to RECOVERY_REQUEUE_CAUSES — this write moves
  // workflowStatus to 'draft' (the consistent not-started shape), so it never
  // produces the todo×advanced-workflowStatus desync Pattern B watches for.
  await recordTransition({
    taskId,
    fromStatus,
    toStatus: 'draft',
    actor: 'system',
    cause: 'stale_terminal_reset',
    metadata: { reason: 'auto_run_rerun_stale_terminal_workflow_status' },
  }).catch(() => {});
  log.info(
    `[ThemeAutoRunScheduler] Task ${taskId} re-run — reset stale workflowStatus ${fromStatus} → draft`,
  );
}

/**
 * No task was found (all_done/all_blocked): try the dev-dry restart (skipped
 * while the idle timer is armed — design point 7, stop takes priority over
 * restart), then a gated backlog refill (task 784), then go idle-but-armed.
 *
 * all_blocked shares the all_done idle path on purpose (task 615): staying
 * 'running' against a fully-wedged theme would spin forever, and a backlog
 * refill is the natural unblocker. Only the REPORTING differs, so a wedged
 * loop is never mistaken for a normal completion.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme with no selectable task / 選べるタスクが無いテーマ
 * @param allBlocked - true for all_blocked, false for all_done / 全件ブロックか
 */
export async function handleNoWorkFound(
  prisma: PrismaClient,
  themeId: number,
  allBlocked: boolean,
): Promise<void> {
  // Design point 7 (task 784): the idle-stop takes priority — when the idle
  // timer is armed this dry point starts the timer instead of restarting
  // (the task-boundary restart above already covered HEAD movement between
  // tasks).
  const idleTimerArmed = (await getIdleStopMinutes()) > 0;
  if (!idleTimerArmed && (await maybeRestartForUpdate(themeId))) return;

  // Before idling, try a gated backlog refill (task 784: held while the idle
  // timer is actively counting, or outside the nightly self-refill window)
  // so a theme that ran out of work keeps progressing when allowed. When
  // tasks were created, stay active — the next tick selects them.
  const now = new Date();
  const canRefill = await shouldRefillBacklogNow(themeId, now);
  if (canRefill) {
    const created = await promoteBacklogForTheme(themeId).catch((err) => {
      log.warn({ err, themeId }, '[ThemeAutoRunScheduler] Backlog promotion failed');
      return 0;
    });
    if (created > 0) {
      await markSelfRefillSucceeded(themeId, now);
      log.info(
        `[ThemeAutoRunScheduler] Theme ${themeId} — promoted ${created} backlog task(s); staying active`,
      );
      logCycleEvent('backlog.refill', {
        theme: themeId,
        created,
        msg: 'refilled from backlog — staying active',
      });
      broadcastAutoRunUpdateImpl(themeId);
      return;
    }
  }

  // Task 1595: a task parked on a human decision is pending work. An idle theme resumes only for
  // human-filed tasks while the idle timer counts, so a backlog-filed one would never restart
  // after the decision and the timer would stop auto-run. Stay 'running' and let selection retry.
  if (await hasDecisionParkedWork(prisma, themeId)) return;

  // All tasks done and backlog empty/capped/disabled/held — go idle but stay
  // ARMED (enabled:true) so processIdleThemes auto-resumes when new work
  // appears. A USER stop sets enabled:false (finalizeStop) and is therefore
  // never auto-resumed. This closes the perpetual loop. idleSince is set in
  // the SAME write (task 784) — the idle-stop timer's origin.
  await prisma.themeAutoRun.updateMany({
    where: { themeId },
    data: {
      status: 'idle',
      enabled: true,
      currentTaskId: null,
      idleSince: now,
    } as unknown as Parameters<typeof prisma.themeAutoRun.updateMany>[0]['data'],
  });

  // Observability (task 784): why self-refill was skipped, attached to the
  // SAME theme.idle event below instead of a separate cycle-event type.
  const refillSkippedReason = canRefill ? undefined : await computeRefillSkippedReason(now);

  // "All done" can hide open tasks the selector never picks (workflowDisabled
  // / autoRunExcluded / awaiting_question): #911 sat on a forgotten
  // workflowDisabled hold from 2026-09-10 while every dry point reported a
  // clean all_done. Held tasks are reported on the all_blocked branch too: one
  // blocked task routes every dry point there, and a hold on some OTHER task
  // became invisible again (measured 2026-09-27: "1 blocked" while four
  // further tasks sat held).
  const heldFields = (held: Awaited<ReturnType<typeof countHeldTasks>>) => ({
    refillSkippedReason,
    held: held.total,
    heldWorkflowDisabled: held.workflowDisabled,
    heldAutoRunExcluded: held.autoRunExcluded,
    heldAwaitingQuestion: held.awaitingQuestion,
  });
  if (allBlocked) {
    // Wedged, not finished: report with a DISTINCT cause + notification so
    // the dead loop is visible. Same 'theme.idle' event as all_done — the
    // machine distinction is the `cause` field.
    const blockedCount = await prisma.task
      .count({ where: { themeId, status: 'blocked', parentId: null } })
      .catch(() => 0);
    const escalatedCount = await countEscalatedBlocked(prisma).catch(() => 0);
    const held = await countHeldTasks(prisma, themeId);
    const heldNote = held.total > 0 ? `; ${held.total} held: ${formatHeldTasks(held)}` : '';
    log.info(
      `[ThemeAutoRunScheduler] Theme ${themeId} — ALL remaining tasks blocked (${blockedCount}), idle (armed)${heldNote}`,
    );
    logCycleEvent('theme.idle', {
      theme: themeId,
      cause: 'all_blocked',
      blocked: blockedCount,
      escalated: escalatedCount,
      ...heldFields(held),
      msg: 'all runnable tasks are blocked — wedged, idle but armed',
    });
    await notifyAllBlocked(themeId, blockedCount, escalatedCount);
    if (held.total > 0) await notifyHeldTasks(themeId, held);
  } else {
    const held = await countHeldTasks(prisma, themeId);
    const heldNote = held.total > 0 ? `; ${held.total} held: ${formatHeldTasks(held)}` : '';
    log.info(`[ThemeAutoRunScheduler] Theme ${themeId} — all tasks done, idle (armed)${heldNote}`);
    logCycleEvent('theme.idle', {
      theme: themeId,
      cause: 'all_done_backlog_empty',
      ...heldFields(held),
      msg: 'all tasks done, idle but armed (awaiting new work)',
    });
    await notifyAllDone(themeId);
    if (held.total > 0) await notifyHeldTasks(themeId, held);
  }
  broadcastAutoRunUpdateImpl(themeId);
}

/**
 * Best-effort explanation for why shouldRefillBacklogNow returned false at
 * the just-idled instant (idleSince == now), for the theme.idle cycle event
 * (task 784). Re-derives from the same pure predicates rather than changing
 * shouldRefillBacklogNow's boolean contract.
 */
async function computeRefillSkippedReason(
  now: Date,
): Promise<'outside_window' | 'already_refilled_today' | 'timer_active'> {
  // idleSince was just set to `now` in the same write, so at this exact
  // instant the timer (when armed) is always actively counting (elapsed=0).
  if ((await getIdleStopMinutes()) > 0) return 'timer_active';
  const windowStart = await getSelfRefillWindowStart();
  if (!isWithinSelfRefillWindow(now, windowStart)) return 'outside_window';
  return 'already_refilled_today';
}
