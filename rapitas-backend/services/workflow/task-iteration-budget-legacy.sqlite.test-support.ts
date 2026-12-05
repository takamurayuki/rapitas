/**
 * task-iteration-budget-legacy.sqlite.test-support
 *
 * Test-only: the budget judgement as of base commit 8c40c8121, with its reads
 * and their arguments unchanged (task 1694) except the time axis, which follows
 * task 1774. The comparison baseline for the identity and performance tests;
 * production code never imports it.
 */
import { prisma } from '../../config/database';
import { getTaskSpendUsdSince, resolveTaskBudgetUsd } from './task-budget';
import { reportLifetimeSpendNotice } from './task-spend-notice';
import { detectRepeatLoop, REPEAT_LOOP_WINDOW_MS } from './incident-signature-repeat-loop';
import { totalWorkedMs, workedUpperBoundMs } from './task-iteration-budget-active-clock';
import { readExecutionSegments } from '../agents/execution-segment-store';
import { countNonAdvancingTransitions } from './task-iteration-budget-status';
import { isAwaitingMergeWithPr, sliceAfterLastSuccess } from './task-iteration-budget-success';
import type { IterationBudgetState } from './task-iteration-budget.types';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import { TASK_DESCRIPTION_UPDATED_CAUSE } from './plan-decision/plan-decision-causes';
import {
  isHaltSideTransitionCause,
  iterationTimeBudgetMs,
  resolveIterationBudgetState,
  resolveIterationWindowStart,
} from './task-iteration-budget';

/**
 * The pre-change judgement (without the fail-open wrapper: a failed read must
 * surface in a comparison, not read as "no halt").
 *
 * @param taskId - Task to judge / 判定対象タスク
 * @param guards - Same gates as the product function / 除外ゲート
 * @param nowMs - Current time (ms) / 現在時刻
 * @returns Halt decision / 停止判定
 */
export async function resolveIterationBudgetForTaskLegacy(
  taskId: number,
  guards: { themeAutoRunEnabled?: boolean | null },
  nowMs: number,
): Promise<IterationBudgetState> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { workflowStatus: true, createdAt: true, githubPrId: true },
  });
  if (!task) return { shouldHalt: false };

  const windowStart = (await resolveIterationWindowStart(taskId)) ?? task.createdAt;
  const windowStartMs = windowStart.getTime();

  const [spentUsd, attemptsInWindow, executionRows, transitionsInWindow, budget] =
    await Promise.all([
      getTaskSpendUsdSince(taskId, windowStart),
      prisma.agentExecution.count({
        where: {
          ...NOT_REVIEW_COST_ROW,
          session: { config: { taskId } },
          OR: [{ startedAt: null }, { startedAt: { gte: windowStart } }],
        },
      }),
      prisma.agentExecution.findMany({
        where: { session: { config: { taskId } } },
        select: {
          id: true,
          status: true,
          startedAt: true,
          completedAt: true,
          heartbeatAt: true,
          executionTimeMs: true,
        },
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
          metadata: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
      resolveTaskBudgetUsd(taskId),
    ]);

  const allWork = transitionsInWindow.filter((t) => !isHaltSideTransitionCause(t.cause));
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

  const statusRepeatCount = countNonAdvancingTransitions(
    workTransitions,
    isHaltSideTransitionCause,
  );

  const timedRows = executionRows.map((r) => ({
    id: r.id,
    status: r.status,
    startedAtMs: r.startedAt?.getTime() ?? null,
    completedAtMs: r.completedAt?.getTime() ?? null,
    heartbeatAtMs: r.heartbeatAt?.getTime() ?? null,
    executionTimeMs: r.executionTimeMs,
  }));
  let workedMs = workedUpperBoundMs(timedRows, nowMs, windowStartMs);
  if (workedMs >= iterationTimeBudgetMs()) {
    const segments = await readExecutionSegments(prisma, taskId);
    workedMs = totalWorkedMs(timedRows, segments, nowMs, windowStartMs);
  }

  void reportLifetimeSpendNotice(taskId, task.workflowStatus);
  return resolveIterationBudgetState({
    nowMs,
    windowStartMs,
    activeClockStartMs: nowMs - workedMs,
    spentUsd,
    costBudgetUsd: budget.budgetUsd,
    attemptsInWindow,
    repeatLoop,
    statusRepeatCount,
    pendingVerification:
      task.workflowStatus === 'in_progress' || task.workflowStatus === 'verify_done',
    ...guards,
  });
}
