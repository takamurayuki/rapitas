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
import { resumeIdleThemeIfUnchanged } from './idle-theme-resume';
import { countCiRedTodo } from '../../self-improvement/ci-green-keeper-task';
import { broadcastAutoRunUpdateImpl } from './auto-run-lifecycle';

const log = createLogger('theme-auto-run-scheduler');

/** Cause codes for an idle theme resuming (mirrors the `theme.resumed` event). */
type ResumeCause =
  | 'new_todo'
  | 'backlog_promotable'
  | 'concern_bypass'
  | 'manual_task_rearm'
  | 'ci_red_rearm'
  | 'concern_rearm'
  | 'question_answered'
  | 'eligible_at_expiry';

/** Resume via the conditional write; announce it only when the write took. */
async function resumeIdleTheme(
  prisma: PrismaClient,
  state: ThemeAutoRunState,
  cause: ResumeCause,
  todo: number,
  now: Date,
): Promise<void> {
  if (!(await resumeIdleThemeIfUnchanged(prisma, state, now))) return;
  const { themeId } = state;
  broadcastAutoRunUpdateImpl(themeId);
  // previousEnabled keeps every enabled flip visible (silent-flip incident, task 784).
  log.info(
    { themeId, todo, cause, previousEnabled: state.enabled },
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
async function resumeOnNewWork(
  prisma: PrismaClient,
  state: ThemeAutoRunState,
  now: Date,
): Promise<boolean> {
  const { themeId } = state;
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
    await resumeIdleTheme(prisma, state, 'new_todo', todo, now);
    return true;
  }
  if (await hasPromotableBacklog(themeId, now)) {
    await resumeIdleTheme(prisma, state, 'backlog_promotable', 0, now);
    return true;
  }
  return false;
}

/** Resume when an urgent/high concern could be promoted right now. */
async function resumeOnCriticalConcern(
  prisma: PrismaClient,
  state: ThemeAutoRunState,
  now: Date,
): Promise<void> {
  if (await attemptCriticalConcernBypass(state.themeId)) {
    await resumeIdleTheme(prisma, state, 'concern_bypass', 0, now);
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
    if (await resumeOnNewWork(prisma, state, now)) return false;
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
      await resumeIdleTheme(prisma, state, 'new_todo', humanTodo, now);
      return false;
    }
    // A red mainline does not wait for the countdown either (task 2345).
    const ciRedTodo = await countCiRedTodo(prisma, state.themeId);
    if (ciRedTodo > 0) {
      await resumeIdleTheme(prisma, state, 'ci_red_rearm', ciRedTodo, now);
      return false;
    }
    const verdict = await judgeIdleTheme(prisma, state.themeId, state.idleSince, false);
    if (verdict.action === 'resume') {
      await resumeIdleTheme(prisma, state, 'question_answered', verdict.todo, now);
    } else if (verdict.action === 'wait') {
      await resumeOnCriticalConcern(prisma, state, now);
    }
    return false;
  }

  if (idleStopMinutes > 0) {
    // Not counting down and the timer is armed → it has expired.
    if (!isIdleTimerExpired(state.idleSince, idleStopMinutes, now)) return false;
    const verdict = await judgeIdleTheme(prisma, state.themeId, state.idleSince, true);
    if (verdict.action === 'resume') {
      await resumeIdleTheme(prisma, state, 'eligible_at_expiry', verdict.todo, now);
    } else if (verdict.action === 'hold') {
      // Waiting for a person: urgent concerns still wake it, no nightly refill.
      await resumeOnCriticalConcern(prisma, state, now);
    } else if (verdict.action === 'stop') {
      await stopThemeForIdleTimeout(state.themeId);
      broadcastAutoRunUpdateImpl(state.themeId);
      return true;
    }
    return false;
  }

  // Timer disabled (idleStopMinutes=0): legacy resume.
  await resumeOnNewWork(prisma, state, now);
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
    await resumeIdleTheme(prisma, state, 'manual_task_rearm', manualTodo, now);
    return;
  }

  // A CI repair is filed directly as a task, so no open concern is left to wake the theme.
  const ciRedTodo = await countCiRedTodo(prisma, state.themeId);
  if (ciRedTodo > 0) {
    await resumeIdleTheme(prisma, state, 'ci_red_rearm', ciRedTodo, now);
    return;
  }

  // An urgent/high concern re-arms a TIMER stop too (#952, option 1). It
  // already returned the theme to work while the countdown ran; one minute
  // after the stop the same concern could not, so the system's reaction to
  // its own urgent findings depended on which side of the boundary they fell.
  if (await attemptCriticalConcernBypass(state.themeId)) {
    await resumeIdleTheme(prisma, state, 'concern_rearm', 0, now);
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
