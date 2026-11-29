/**
 * task-iteration-budget
 *
 * Single task-wide halt judgement combining the four previously-separate
 * repeat axes (time / cost / attempts / same-cause repeat) plus a
 * no-progress fallback, per task 881. Existing modules keep their current
 * responsibilities unchanged — this module only ADDS a stop decision on top
 * of their outputs (see plan.md §重複・置換範囲マッピング):
 *   - cost figures come from task-budget.ts's getTaskSpendUsdSince, summed
 *     over the current iteration window only (a lifetime total re-halted
 *     every over-budget task on each selection after a window reset)
 *   - same-cause repeat comes from incident-signature-repeat-loop.ts's
 *     detectRepeatLoop (reused as-is, forgiveness budget included)
 *   - the window-reset boundary follows the same event-driven pattern as
 *     verify-self-repair-budget.ts's resolveRepairWindowStart
 *
 * `resolveIterationBudgetState` is a pure predicate (DB-independent, unit
 * testable) mirroring detectStagnation's input-snapshot style.
 * `resolveIterationBudgetForTask` is the DB-wiring async assembler — it owns
 * fail-open behavior (a read failure never halts a task) and escalates via
 * an error log plus a deduplicated concern-backlog filing once 3 consecutive
 * read failures occur for the same task.
 */

import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { getTaskSpendUsdSince } from './task-budget';
import { reportLifetimeSpendNotice } from './task-spend-notice';
import { detectRepeatLoop, REPEAT_LOOP_WINDOW_MS } from './incident-signature-repeat-loop';
import { activeClockStartMs } from './task-iteration-budget-active-clock';
import { countNonAdvancingTransitions } from './task-iteration-budget-status';
import { isAwaitingMergeWithPr, sliceAfterLastSuccess } from './task-iteration-budget-success';
import { submitConcern } from '../memory/concern-backlog-service';
import type { IterationBudgetState } from './task-iteration-budget.types';
import {
  isHaltSideTransitionCause,
  iterationTimeBudgetMs,
  resolveIterationWindowStart,
} from './task-iteration-budget-config';
import { resolveIterationBudgetState } from './task-iteration-budget-state';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import { TASK_DESCRIPTION_UPDATED_CAUSE } from './plan-decision/plan-decision-causes';

export {
  isHaltSideTransitionCause,
  iterationTimeBudgetMs,
  iterationCostBudgetUsd,
  iterationAttemptsBudget,
  noProgressStatusRepeatMin,
  noProgressAttemptsMin,
  resolveIterationWindowStart,
} from './task-iteration-budget-config';
export {
  resolveIterationBudgetState,
  type IterationBudgetInput,
} from './task-iteration-budget-state';

const log = createLogger('task-iteration-budget');

/** Per-task consecutive DB-read-failure counter for {@link resolveIterationBudgetForTask}'s fail-open escalation. */
const consecutiveReadFailures = new Map<number, number>();

/**
 * DB-wiring assembler for {@link resolveIterationBudgetState}. Fails open on
 * any read error (never halts a task on a DB blip) and escalates via a
 * distinct log signature once 3 consecutive failures occur for the same task
 * — an unconditional fail-open would otherwise hide a sustained outage.
 *
 * @param taskId - Task about to be considered for dispatch. / 判定対象タスク
 * @param guards - Structural/withdrawal gates the caller already knows (mirrors detectStagnation's caller-supplied gates). / 呼び出し元が把握済みの除外ゲート
 * @param nowMs - Current time (ms), injectable for tests. / 現在時刻
 * @returns Halt decision, shouldHalt=false on any read failure. / 停止判定
 */
export async function resolveIterationBudgetForTask(
  taskId: number,
  guards: {
    isWorkflowManaged?: boolean | null;
    manuallyWithdrawn?: boolean | null;
    themeAutoRunEnabled?: boolean | null;
  },
  nowMs: number = Date.now(),
): Promise<IterationBudgetState> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true, createdAt: true, githubPrId: true },
    });
    if (!task) return { shouldHalt: false };

    const windowStart = (await resolveIterationWindowStart(taskId)) ?? task.createdAt;
    const windowStartMs = windowStart.getTime();

    // Cost is windowed like attempts: a reset (retry / answered question /
    // replan) grants a fresh slate on every axis, not just on the counters.
    const [spentUsd, attemptsInWindow, executionStarts, transitionsInWindow] = await Promise.all([
      getTaskSpendUsdSince(taskId, windowStart),
      prisma.agentExecution.count({
        where: {
          ...NOT_REVIEW_COST_ROW,
          session: { config: { taskId } },
          OR: [{ startedAt: null }, { startedAt: { gte: windowStart } }],
        },
      }),
      // Time axis clock: the latest stretch of executions, so a task held or
      // idle for days is not "over time" the second it is re-selected (#911).
      prisma.agentExecution.findMany({
        where: {
          session: { config: { taskId } },
          OR: [{ startedAt: null }, { startedAt: { gte: windowStart } }],
        },
        select: { startedAt: true },
      }),
      prisma.workflowTransition.findMany({
        where: {
          taskId,
          NOT: { cause: TASK_DESCRIPTION_UPDATED_CAUSE },
          createdAt: { gte: new Date(nowMs - REPEAT_LOOP_WINDOW_MS) },
        },
        select: {
          cause: true,
          createdAt: true,
          actor: true,
          invariantViolation: true,
          toStatus: true,
          fromStatus: true,
          metadata: true, // the bounce reason, so a new finding is not read as no progress
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    // Drop the stop side's own transitions before either signal below —
    // otherwise each halt re-arms the next one (see HALT_SIDE_CAUSES).
    const allWork = transitionsInWindow.filter((t) => !isHaltSideTransitionCause(t.cause));
    // NOTE: bounces before a PR-created/awaiting-merge transition are not "no
    // progress" — count only what follows the last success (task 1018, #1009).
    const workTransitions = isAwaitingMergeWithPr({
      workflowStatus: task.workflowStatus,
      githubPrId: task.githubPrId,
      lastToStatus: allWork[allWork.length - 1]?.toStatus,
    })
      ? []
      : sliceAfterLastSuccess(allWork);

    const repeatLoop = detectRepeatLoop({
      transitions: workTransitions.map((t) => ({
        cause: t.cause,
        createdAtMs: t.createdAt.getTime(),
        actor: t.actor,
        invariantViolation: t.invariantViolation,
      })),
      nowMs,
      taskStatus: undefined,
    });

    // Condition ①: transitions that did not advance the workflow (same status
    // re-recorded or a step back), excluding reset-family causes. NOTE: the old
    // "toStatus === current workflowStatus" count fired on progressing tasks
    // whose re-runs passed the same statuses twice (task 994, 984/986).
    const statusRepeatCount = countNonAdvancingTransitions(
      workTransitions,
      isHaltSideTransitionCause,
    );

    consecutiveReadFailures.delete(taskId);
    // Informational, never a halt input: the windowed `spentUsd` above is reset
    // by every retry/replan, so nobody was ever told how much a task had spent
    // in total. See task-spend-notice.ts for the measured reason.
    void reportLifetimeSpendNotice(taskId, task.workflowStatus);
    return resolveIterationBudgetState({
      nowMs,
      windowStartMs,
      activeClockStartMs: activeClockStartMs(
        executionStarts.map((e) => e.startedAt?.getTime()),
        windowStartMs,
        nowMs,
        iterationTimeBudgetMs(),
      ),
      spentUsd,
      attemptsInWindow,
      repeatLoop,
      statusRepeatCount,
      // verify_done covers both publication (no PR yet) and the merge wait
      // (PR open): neither dispatches an agent. A ci_repair moves the task
      // back to an implementer status, where the halt fires as intended.
      pendingVerification:
        task.workflowStatus === 'in_progress' || task.workflowStatus === 'verify_done',
      ...guards,
    });
  } catch (err) {
    const failures = (consecutiveReadFailures.get(taskId) ?? 0) + 1;
    consecutiveReadFailures.set(taskId, failures);
    log.warn(
      { err, taskId, failures },
      '[task-iteration-budget] Read failed — failing open (no halt) this evaluation',
    );
    if (failures >= 3) {
      log.error(
        { taskId, failures },
        '[task-iteration-budget] 3+ consecutive read failures — iteration budget is blind for this task, investigate DB connectivity',
      );
      // fail-open unconditionally hides an outage (plan.md §DB参照失敗時の方針) —
      // surface it via the concern backlog so a sustained DB problem is not
      // silently swallowed. dedupKey collapses repeats of the SAME task's
      // ongoing outage into one open concern instead of filing on every
      // subsequent evaluation past the 3rd failure.
      submitConcern({
        title: `タスク#${taskId}の反復予算判定がDB参照失敗で3回連続blind化`,
        detail:
          `task-iteration-budget.ts の resolveIterationBudgetForTask がタスク#${taskId}に対して` +
          `${failures}回連続でDB参照に失敗し、fail-openのため停止判定を行えていません。` +
          `DB接続状況を確認してください。`,
        type: 'other',
        severity: 'medium',
        location: 'rapitas-backend/services/workflow/task-iteration-budget.ts',
        originTaskId: taskId,
        source: 'agent',
        dedupKey: `task-iteration-budget:read-failure-escalation:${taskId}`,
      }).catch((concernErr) => {
        log.warn(
          { err: concernErr, taskId },
          '[task-iteration-budget] Failed to file the read-failure escalation concern',
        );
      });
    }
    return { shouldHalt: false };
  }
}
