/**
 * task-iteration-budget-reads
 *
 * The one read of a task's executions behind an iteration-budget judgement:
 * windowed and lifetime spend, attempts and execution timings all come from the
 * same rows (task 1694: they used to be four separate scans every 12s). Reads
 * only; it neither caches nor judges.
 */
import { prisma } from '../../config/database';
import { REVIEW_COST_COMMAND } from '../agents/review-cost-rows';
import { rollUpTaskSpend } from './task-spend-rollup';
import type { TimedExecutionRow } from './task-iteration-budget-active-clock';

/** What the budget needs to know about a task's executions. */
export interface BudgetExecutionFacts {
  /** Spend inside the iteration window. */
  spentUsd: number;
  /** Spend over the task's whole history. */
  lifetimeSpentUsd: number;
  /** Runs inside the window, review cost rows excluded. */
  attemptsInWindow: number;
  /** Timing columns of every row; the time axis applies the window itself. */
  timedRows: TimedExecutionRow[];
}

/**
 * Read a task's executions once and derive every budget input from them.
 *
 * The reads are deliberately sequential. Session ids are resolved first so the
 * executions are found through `sessionId`'s index (the `session.config.taskId`
 * relation filter scanned the whole table). The review-row ids are read AFTER
 * the rows, so every review row among the rows already exists by then and can
 * never be counted as an attempt. `command` is left out of the row read: a CLI
 * run's command is the whole task description.
 *
 * @param taskId - Task to read / 対象タスクID
 * @param windowStart - Iteration window start / 反復窓の起点
 * @returns Spend, attempts and execution timings / 費用・試行数・実行時間の列
 * @throws Propagates the Prisma error on a failed read. / DB読み取り失敗時に例外を伝播
 */
export async function readBudgetExecutionFacts(
  taskId: number,
  windowStart: Date,
): Promise<BudgetExecutionFacts> {
  const config = await prisma.developerModeConfig.findUnique({
    where: { taskId },
    select: { agentSessions: { select: { id: true } } },
  });
  const sessionIds = config?.agentSessions.map((s) => s.id) ?? [];
  if (sessionIds.length === 0) {
    return { spentUsd: 0, lifetimeSpentUsd: 0, attemptsInWindow: 0, timedRows: [] };
  }
  const rows = await prisma.agentExecution.findMany({
    where: { sessionId: { in: sessionIds } },
    select: {
      id: true,
      costUsd: true,
      claudeSessionId: true,
      startedAt: true,
      status: true,
      completedAt: true,
      heartbeatAt: true,
      executionTimeMs: true,
    },
  });
  const reviewRows = await prisma.agentExecution.findMany({
    where: { sessionId: { in: sessionIds }, command: REVIEW_COST_COMMAND },
    select: { id: true },
  });
  const reviewIds = new Set(reviewRows.map((r) => r.id));
  // Cost increments depend on input order when two rows share a startedAt.
  const ordered = [...rows].sort((a, b) => a.id - b.id);
  const sinceMs = windowStart.getTime();
  // A row with no startedAt is pending, not old, so it is inside the window.
  const inWindow = ordered.filter((r) => !r.startedAt || r.startedAt.getTime() >= sinceMs);
  // NOTE: The spend roll-up always walks the FULL history — costUsd is the
  // CLI session's cumulative figure, so the window applies to the increments.
  return {
    spentUsd: rollUpTaskSpend(ordered, windowStart),
    lifetimeSpentUsd: rollUpTaskSpend(ordered, null),
    attemptsInWindow: inWindow.filter((r) => !reviewIds.has(r.id)).length,
    timedRows: ordered.map((r) => ({
      id: r.id,
      status: r.status,
      startedAtMs: r.startedAt?.getTime() ?? null,
      completedAtMs: r.completedAt?.getTime() ?? null,
      heartbeatAtMs: r.heartbeatAt?.getTime() ?? null,
      executionTimeMs: r.executionTimeMs ?? null,
    })),
  };
}
