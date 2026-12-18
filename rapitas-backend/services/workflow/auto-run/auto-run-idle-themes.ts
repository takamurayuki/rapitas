/**
 * auto-run-idle-themes
 *
 * Handles themes in 'idle' status: resume on new work, the idle-stop timer
 * (task 784) with its hold for unanswered questions (task 1991), and re-arming
 * after a timer stop. The judgement reads live in auto-run-idle-stop.ts and the
 * timer predicates / stop write in auto-run-idle-timer.ts.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';
import { hasPromotableBacklog, promoteBacklogForTheme } from './backlog-task-promoter';
import { logCycleEvent } from '../../observability';
import { eligibleTopLevelTodoWhere } from './auto-run-eligibility';
import type { ThemeAutoRunState } from './theme-auto-run-service';
import {
  getIdleStopMinutes,
  isIdleTimerActivelyCounting,
  isIdleTimerExpired,
  countHumanOriginTodo,
  attemptCriticalConcernBypass,
  stopThemeForIdleTimeout,
  shouldRefillBacklogNow,
  markSelfRefillSucceeded,
} from './auto-run-idle-timer';
import { judgeIdleTheme } from './auto-run-idle-stop';
import { broadcastAutoRunUpdateImpl } from './auto-run-lifecycle';

const log = createLogger('theme-auto-run-scheduler');

/** Cause codes for an idle theme resuming (mirrors the `theme.resumed` event). */
type ResumeCause =
  | 'new_todo'
  | 'backlog_promotable'
  | 'concern_bypass'
  | 'manual_task_rearm'
  | 'concern_rearm'
  | 'question_answered'
  | 'eligible_at_expiry';

/** The row each resume expects to still find; a user stop or pause breaks the match. */
const EXPECTED_ROW = {
  armed: { enabled: true, status: 'idle' },
  timer_stopped: { enabled: false, status: 'idle', idleStoppedAt: { not: null } },
} as const;

/**
 * The only way this module starts a theme, and why it records it. Every caller
 * decides across awaits, so the write is conditional: an unconditional start
 * (startAutoRun) would override a user stop or pause made in the meantime.
 */
async function resumeIfUnchanged(
  prisma: PrismaClient,
  themeId: number,
  cause: ResumeCause,
  todo: number,
  now: Date,
  expected: keyof typeof EXPECTED_ROW = 'armed',
): Promise<void> {
  const { count } = await prisma.themeAutoRun.updateMany({
    where: { themeId, ...EXPECTED_ROW[expected] } as unknown as Parameters<
      typeof prisma.themeAutoRun.updateMany
    >[0]['where'],
    data: {
      enabled: true,
      status: 'running',
      startedAt: now,
      lastError: null,
      idleSince: null,
      idleStoppedAt: null,
    } as unknown as Parameters<typeof prisma.themeAutoRun.updateMany>[0]['data'],
  });
  if (count === 0) return;
  broadcastAutoRunUpdateImpl(themeId);
  // previousEnabled keeps every enabled flip visible (silent-flip incident, task 784).
  log.info(
    { themeId, todo, cause, previousEnabled: expected === 'armed' },
    '[ThemeAutoRunScheduler] new work appeared — auto-resumed idle theme',
  );
  logCycleEvent('theme.resumed', {
    theme: themeId,
    todo,
    cause,
    msg: 'idle theme auto-resumed (new work appeared)',
  });
}

/**
 * Resume on a runnable task, else on a promotable backlog item. A fresh todo
 * short-circuits the (gated) backlog check.
 */
async function resumeOnNewWork(prisma: PrismaClient, themeId: number, now: Date): Promise<boolean> {
  // Mirror selectNextTask's eligibility via eligibleTopLevelTodoWhere
  // (parentId:null — the scheduler only drives TOP-LEVEL tasks; subtasks are
  // run by AIOrchestra — plus workflowDisabled/awaiting_question exclusion).
  // Counting a task selectNextTask would refuse (subtask, workflowDisabled,
  // or awaiting_question) resumes the theme, which then goes straight back to
  // idle/all_done because selection skips it — a 12s idle⇄running flap that
  // never made progress (task 635, task 884).
  const todo = await prisma.task
    .count({ where: eligibleTopLevelTodoWhere(themeId) })
    .catch(() => 0);
  if (todo > 0) {
    await resumeIfUnchanged(prisma, themeId, 'new_todo', todo, now);
    return true;
  }
  if (await hasPromotableBacklog(themeId, now)) {
    await resumeIfUnchanged(prisma, themeId, 'backlog_promotable', 0, now);
    return true;
  }
  return false;
}

/** Resume when an urgent/high concern could be promoted right now. */
async function resumeOnCriticalConcern(
  prisma: PrismaClient,
  themeId: number,
  now: Date,
): Promise<void> {
  if (await attemptCriticalConcernBypass(themeId)) {
    await resumeIfUnchanged(prisma, themeId, 'concern_bypass', 0, now);
  }
}

/**
 * Handle a single ARMED (enabled:true) idle theme: resume on human-filed work
 * or a promotable backlog, otherwise run the idle-stop timer (task 784). At
 * expiry a theme with runnable work resumes, one awaiting an answer is held,
 * and only an empty one is stopped (task 1991).
 *
 * @returns true when this pass stopped the theme (timer expired). / タイマー満了で停止したら true
 */
async function processArmedIdleTheme(
  prisma: PrismaClient,
  state: ThemeAutoRunState,
  idleStopMinutes: number,
  now: Date,
): Promise<boolean> {
  if (!state.idleSince) {
    // A row that went idle before the timer existed (or before this write
    // path started stamping idleSince): check for immediate work first —
    // same as the timer-disabled legacy path — then start the timer.
    if (await resumeOnNewWork(prisma, state.themeId, now)) return false;
    if (idleStopMinutes > 0) {
      await prisma.themeAutoRun
        .updateMany({
          where: { themeId: state.themeId },
          data: { idleSince: now } as unknown as Parameters<
            typeof prisma.themeAutoRun.updateMany
          >[0]['data'],
        })
        .catch(() => {});
    }
    return false;
  }

  const activelyCounting = isIdleTimerActivelyCounting(
    { enabled: state.enabled, status: state.status, idleSince: state.idleSince },
    idleStopMinutes,
    now,
  );

  if (activelyCounting) {
    // Countdown running (task 784, design points 2 & 3): a human filing, an
    // answer (task 1991) or a high/urgent concern returns the theme to normal
    // operation immediately; an ordinary backlog refill stays HELD until the
    // countdown ends.
    const humanTodo = await countHumanOriginTodo(state.themeId);
    if (humanTodo > 0) {
      await resumeIfUnchanged(prisma, state.themeId, 'new_todo', humanTodo, now);
      return false;
    }
    const verdict = await judgeIdleTheme(prisma, state.themeId, state.idleSince, false);
    if (verdict.action === 'resume') {
      await resumeIfUnchanged(prisma, state.themeId, 'question_answered', verdict.todo, now);
    } else if (verdict.action === 'wait') {
      await resumeOnCriticalConcern(prisma, state.themeId, now);
    }
    return false;
  }

  if (idleStopMinutes > 0) {
    // Not counting down and the timer is armed → it has expired.
    if (!isIdleTimerExpired(state.idleSince, idleStopMinutes, now)) return false;
    const verdict = await judgeIdleTheme(prisma, state.themeId, state.idleSince, true);
    if (verdict.action === 'resume') {
      await resumeIfUnchanged(prisma, state.themeId, 'eligible_at_expiry', verdict.todo, now);
    } else if (verdict.action === 'hold') {
      // Waiting for a person: urgent concerns still wake it, no nightly refill.
      await resumeOnCriticalConcern(prisma, state.themeId, now);
    } else if (verdict.action === 'stop') {
      await stopThemeForIdleTimeout(state.themeId);
      broadcastAutoRunUpdateImpl(state.themeId);
      return true;
    }
    return false;
  }

  // Timer disabled (idleStopMinutes=0): legacy resume.
  await resumeOnNewWork(prisma, state.themeId, now);
  return false;
}

/**
 * Handle a single STOPPED (enabled:false) idle theme (task 784): a USER stop
 * (idleStoppedAt null) stays stopped forever. A TIMER stop re-arms on a
 * human-filed task (design point 5 — "手動でタスクが起票されたら…自動再アーム")
 * or, since #952, on an urgent/high concern — the same signal that already
 * bypasses the countdown before the stop. The nightly self-refill still does
 * NOT re-arm it: the theme learns (self-refills in place) but ordinary
 * backlog alone does not wake it.
 */
async function processStoppedIdleTheme(
  prisma: PrismaClient,
  state: ThemeAutoRunState,
  now: Date,
): Promise<void> {
  if (!state.idleStoppedAt) return; // user stop → stay stopped

  // Same reason as processArmedIdleTheme (task 884): count only tasks
  // selectNextTask would also accept, or a re-arm here just bounces straight
  // back to idle once the auto-run loop rejects the same task.
  const manualTodo = await prisma.task
    .count({ where: eligibleTopLevelTodoWhere(state.themeId, { autoCreatedFromBacklog: false }) })
    .catch(() => 0);
  if (manualTodo > 0) {
    const cause = 'manual_task_rearm';
    await resumeIfUnchanged(prisma, state.themeId, cause, manualTodo, now, 'timer_stopped');
    return;
  }

  // An urgent/high concern re-arms a TIMER stop too (#952, option 1). It
  // already returned the theme to work while the countdown ran; one minute
  // after the stop the same concern could not, so the system's reaction to
  // its own urgent findings depended on which side of the boundary they fell.
  if (await attemptCriticalConcernBypass(state.themeId)) {
    await resumeIfUnchanged(prisma, state.themeId, 'concern_rearm', 0, now, 'timer_stopped');
    return;
  }

  // Learning loop maintained while stopped (design point 6): self-refill may
  // still run in place, but it does NOT re-arm auto-run (design point 5).
  if (await shouldRefillBacklogNow(state.themeId, now)) {
    const created = await promoteBacklogForTheme(state.themeId).catch((err) => {
      log.warn(
        { err, themeId: state.themeId },
        '[ThemeAutoRunScheduler] Backlog self-refill while stopped failed',
      );
      return 0;
    });
    logCycleEvent('backlog.refill_while_stopped', {
      theme: state.themeId,
      created,
      msg: 'nightly self-refill ran while auto-run is idle-stopped (not re-armed)',
    });
    if (created > 0) await markSelfRefillSucceeded(state.themeId, now);
  }
}

/**
 * Auto-resume themes that completed all work and went idle-but-ARMED
 * (enabled:true) once new work appears — a fresh todo task, or a backlog item
 * that can now be promoted. This is what makes auto-run self-sustaining
 * instead of dying at the first dry. A USER stop leaves enabled:false and is
 * never auto-resumed by this loop.
 *
 * Idle-stop timer (task 784): an armed idle theme with no work for
 * idleStopMinutes and nothing awaiting an answer is stopped (enabled:false,
 * notification, cycle event). A
 * TIMER stop is re-armed only by a manual task filing after the stop; a USER
 * stop never is. See processArmedIdleTheme / processStoppedIdleTheme.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param idle - Themes currently in 'idle' status / アイドル状態のテーマ一覧
 * @param now - Decision time (injectable for tests) / 判定時刻
 * @returns true when this pass idle-stopped at least one theme. / この回でタイムアウト停止したテーマがあれば true
 */
export async function processIdleThemesImpl(
  prisma: PrismaClient,
  idle: ThemeAutoRunState[],
  now: Date = new Date(),
): Promise<boolean> {
  if (idle.length === 0) return false;
  const idleStopMinutes = await getIdleStopMinutes();
  let idleTimedOut = false;
  for (const state of idle) {
    try {
      if (!state.enabled) {
        await processStoppedIdleTheme(prisma, state, now);
        continue;
      }
      if (await processArmedIdleTheme(prisma, state, idleStopMinutes, now)) {
        idleTimedOut = true;
      }
    } catch (err) {
      log.warn({ err, themeId: state.themeId }, '[ThemeAutoRunScheduler] idle auto-resume failed');
    }
  }
  return idleTimedOut;
}
