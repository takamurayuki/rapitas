/**
 * zero-progress-wait-reasons
 *
 * The reasons a current task legitimately runs no execution; each one is logged as a quiet
 * cycle event. Not responsible for the parallel re-check hold or for alarming — both stay in
 * the detector so no await separates that hold check from the alarm.
 */
import { prisma } from '../../../config/database';
import { logCycleEvent } from '../../observability';
import { overlapHoldWithinCeiling, isWorkflowSettled } from './zero-progress-lookups';
import { isTaskAwaitingCi } from '../awaiting-ci-lookup';

/**
 * Whether the task is waiting on purpose.
 *
 * @param themeId - Theme reporting running. / 対象テーマ
 * @param taskId - Its current task. / 現在タスク
 * @param since - Start of the zero-progress window (ms). / 計測起点
 * @param nowMs - Current time (ms). / 現在時刻
 * @returns True when it must not be alarmed. / 警告してはいけない待ちなら true
 */
export async function isQuietlyWaiting(
  themeId: number,
  taskId: number,
  since: number,
  nowMs: number,
): Promise<boolean> {
  // Task 1571: first, so a CI wait never reaches the WARN-logging liveness check below.
  if (await isTaskAwaitingCi(taskId, prisma)) {
    logCycleEvent('theme.waiting_for_merge', {
      theme: themeId,
      task: taskId,
      ok: true,
      cause: 'awaiting_ci',
      waitedMinutes: Math.round((nowMs - since) / 60000),
      msg: 'current task waits for CI / the required merge, so no execution is expected',
    });
    return true;
  }

  // Zero executions because the slot is occupied by another task's live
  // execution is WAITING, not spinning — task 856 drew 25 minutes of
  // zero-progress alarms while queued behind task 847's ci_repair
  // (2026-09-05). Log it as a distinct, quiet cycle event.
  const { liveOrQueuedBehind } = await import('../auto-run/queue-wait-exemption');
  if (await liveOrQueuedBehind(prisma, taskId)) {
    logCycleEvent('theme.waiting_for_slot', {
      theme: themeId,
      task: taskId,
      ok: true,
      cause: 'slot_occupied_by_other_task',
      waitedMinutes: Math.round((nowMs - since) / 60000),
      msg: 'current task has no execution yet because another task holds the runner slot',
    });
    return true;
  }

  // Same shape again, one layer up: the overlap guard deliberately runs no
  // execution while a file this task will touch is still open in another
  // auto-PR. Task 1111 drew 17 zero-progress alarms across one 30-minute hold
  // (2026-09-27 15:00-15:15Z) before the ceiling released it and the task
  // finished in 10 minutes. But a hold that OUTLIVES its ceiling is exactly
  // the 905/914/937 bug this detector exists to catch, so only a hold still
  // inside its ceiling is quiet — past it, the alarm below still fires.
  const holdMs = await overlapHoldWithinCeiling(taskId, nowMs);
  if (holdMs != null) {
    logCycleEvent('theme.waiting_for_overlap_hold', {
      theme: themeId,
      task: taskId,
      ok: true,
      cause: 'implement_overlap_hold_active',
      holdMs,
      msg: 'current task has no execution because the overlap guard is holding its implementer',
    });
    return true;
  }

  // A task stopped at its phase checkpoint by the calendar (task 1174) runs
  // no execution until the meeting ends; the hold mark expires then, so an
  // over-long wait still alarms below.
  const { isTaskCalendarHeld } = await import('../../scheduling/calendar-slot/calendar-hold-state');
  if (isTaskCalendarHeld(taskId, new Date(nowMs))) {
    logCycleEvent('theme.waiting_for_calendar_slot', {
      theme: themeId,
      task: taskId,
      ok: true,
      cause: 'calendar_phase_hold_active',
      waitedMinutes: Math.round((nowMs - since) / 60000),
      msg: 'current task has no execution because it waits at a calendar checkpoint',
    });
    return true;
  }

  // Past verify the task runs no agent by design: the PR is open and CI /
  // auto-merge decide the rest. 143 alarms on 2026-10-08 were all this shape
  // (tasks 1142/1145/1107 after verify_done). A task that sits there for good
  // is the stale-queue-item sweep's job (terminal_task_active_item_residue),
  // not this spin detector's.
  if (await isWorkflowSettled(taskId)) {
    logCycleEvent('theme.waiting_for_merge', {
      theme: themeId,
      task: taskId,
      ok: true,
      cause: 'workflow_settled_awaiting_merge',
      waitedMinutes: Math.round((nowMs - since) / 60000),
      msg: 'current task finished verification and awaits CI / auto-merge, so no execution is expected',
    });
    return true;
  }

  return false;
}
