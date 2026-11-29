/**
 * task-iteration-budget-config
 *
 * What the iteration budget is configured with: the causes that reset or are
 * excluded from its window, the environment budgets and the window start.
 * Not responsible for judging a task — see task-iteration-budget-state.
 */
import { prisma } from '../../config/database';

/**
 * WorkflowTransition causes that reset the iteration window (fresh slate).
 *
 * `halt_released` is here for the reason the whole window mechanism exists: an
 * operator releasing a halt has supplied a new hypothesis, and without the reset
 * the next scheduler tick re-reads the same spend and re-halts on the spot —
 * task 881/996's failure (2026-09-20) reproduced by hand.
 */
const WINDOW_RESET_CAUSES = [
  'task_retried',
  'question_resolved',
  'plan_invalid_replan',
  'halt_released',
  // NOTE: A changed plan or criteria is new work: trendline task 1519 was
  // narrowed by plan revisions and a criteria change and still halted at 20
  // attempts counted from an earlier retry (2026-11-21).
  'plan_revision_requested',
  'requirement_evidence_replan',
  'criteria_review_adopted',
];

/**
 * Transition causes written by the STOP side (this budget's own halt, the
 * hang backstop) rather than by the task's work. They are excluded from the
 * repeat-loop and status-repeat inputs: a halt records a same-status
 * transition every tick it fires, so counting it made the first halt prove
 * its own "repeat cause" forever (task 984/985, 2026-09-20: 51 self-repeats).
 */
const HALT_SIDE_CAUSES = new Set(['iteration_budget_halted', 'auto_run_hang_backstop']);

/**
 * Whether a transition cause comes from the halting machinery itself and must
 * not feed the iteration-budget signals.
 *
 * @param cause - WorkflowTransition.cause value. / 遷移の原因
 * @returns True for halt/backstop causes. / 停止側の原因なら true
 */
export function isHaltSideTransitionCause(cause: string | null | undefined): boolean {
  return cause != null && HALT_SIDE_CAUSES.has(cause);
}

/** Time budget after which a task halts with 'budget_time_exceeded' (default 24h). */
export function iterationTimeBudgetMs(): number {
  const v = parseInt(process.env.RAPITAS_ITERATION_TIME_BUDGET_MS ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : 24 * 60 * 60 * 1000;
}

/** Cost budget after which a task halts with 'budget_cost_exceeded' — reuses task-budget.ts's env var. */
export function iterationCostBudgetUsd(): number {
  const v = parseFloat(process.env.RAPITAS_TASK_BUDGET_USD ?? '');
  return Number.isFinite(v) && v >= 0 ? v : 25;
}

/** AgentExecution count within the window after which a task halts with 'budget_attempts_exceeded' (default 8). */
export function iterationAttemptsBudget(): number {
  const v = parseInt(process.env.RAPITAS_ITERATION_ATTEMPTS_BUDGET ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : 8;
}

/** Minimum same/regressed workflowStatus repeats within the window to count as no-progress condition ① (default 2). */
export function noProgressStatusRepeatMin(): number {
  const v = parseInt(process.env.RAPITAS_ITERATION_NO_PROGRESS_STATUS_REPEAT_MIN ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : 2;
}

/** Minimum AgentExecution count within the window to count as no-progress condition ③ (default 3, lower than the attempts budget). */
export function noProgressAttemptsMin(): number {
  const v = parseInt(process.env.RAPITAS_ITERATION_NO_PROGRESS_ATTEMPTS_MIN ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : 3;
}

/**
 * Start of the current iteration window (most recent reset), following the
 * same event-driven-reset pattern as verify-self-repair-budget.ts's
 * resolveRepairWindowStart — old repeat/attempt counts must not be carried
 * past a manual retry, a question resolution, or a plan regeneration, all of
 * which grant the task a fresh slate.
 *
 * @param taskId - Task id / タスクID
 * @returns Window start, or null when never reset. / 窓の起点、無ければ null
 */
export async function resolveIterationWindowStart(taskId: number): Promise<Date | null> {
  const [row, criteria] = await Promise.all([
    prisma.workflowTransition
      .findFirst({
        where: { taskId, cause: { in: WINDOW_RESET_CAUSES } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      })
      .catch(() => null),
    // Replaced acceptance criteria are logged as activity, not as a transition.
    (async () => {
      try {
        return await prisma.activityLog.findFirst({
          where: { taskId, action: 'acceptance_criteria_changed' },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        });
      } catch {
        return null;
      }
    })(),
  ]);
  const dates = [row?.createdAt, criteria?.createdAt].filter((d): d is Date => d instanceof Date);
  if (dates.length === 0) return null;
  return dates.reduce((a, d) => (d > a ? d : a));
}
