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
 * `resolveIterationBudgetForTask` (task-iteration-budget-for-task.ts) is the
 * DB-wiring async assembler — it owns
 * fail-open behavior (a read failure never halts a task) and escalates via
 * an error log plus a deduplicated concern-backlog filing once 3 consecutive
 * read failures occur for the same task.
 */

import { prisma } from '../../config/database';
import { notDelegatedActivity, notDelegatedTransition } from './delegated-answer-marker';
import type {
  HaltReason,
  IterationBudgetState,
  ResumeCondition,
} from './task-iteration-budget.types';

// NOTE: The DB-wiring assembler moved to task-iteration-budget-for-task.ts
// (file-size limit); re-exported so existing imports from this path keep
// working. That module imports this one's pure helpers back — the cycle is
// call-time only (no top-level use of the other side's bindings).
export { resolveIterationBudgetForTask } from './task-iteration-budget-for-task';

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
const HALT_SIDE_CAUSES = new Set([
  'iteration_budget_halted',
  'auto_run_hang_backstop',
  // NOTE: The budget dispatch guard's own stop (budget-dispatch-guard.ts).
  'budget_verifier_tier_held',
  // NOTE: Task 1715's repeat-timeout records are same-status rows; counted, they
  // would trip `no_progress` before the repeat halt does.
  'wall_clock_timeout',
  'wall_clock_streak_reset',
  'wall_clock_repeat_halted',
  // NOTE: Task 1860's preparation overrun records, same-status rows for the same reason.
  'preparation_timeout',
  'preparation_streak_reset',
  'preparation_repeat_halted',
]);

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
        // NOTE: A delegated answer of ラピ (task 1746) is not new work; its
        // question_resolved and criteria_review_adopted keep the window.
        where: { taskId, cause: { in: WINDOW_RESET_CAUSES }, AND: [notDelegatedTransition] },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      })
      .catch(() => null),
    // Replaced acceptance criteria are logged as activity, not as a transition.
    (async () => {
      try {
        return await prisma.activityLog.findFirst({
          where: { taskId, action: 'acceptance_criteria_changed', AND: [notDelegatedActivity] },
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

/** Pure snapshot input for {@link resolveIterationBudgetState}. */
export interface IterationBudgetInput {
  nowMs: number;
  /** Window start (resolveIterationWindowStart result, or the task's createdAt when never reset). */
  windowStartMs: number;
  spentUsd: number;
  /** AgentExecution rows for this task since windowStartMs (or never started). */
  attemptsInWindow: number;
  /**
   * Same-cause repeat-loop detection result (detectRepeatLoop's own
   * forgiveness-budget-aware output) — null when no loop is detected.
   */
  repeatLoop: { cause: string; count: number } | null;
  /** Count of times workflowStatus repeated the same or a regressed value within the window (condition ①). */
  statusRepeatCount: number;
  /**
   * Whether this task can structurally gain a live execution at all — mirrors
   * detectStagnation's StagnationInput.isWorkflowManaged. `false` skips
   * detection entirely (a legitimate indefinite wait, not a stall).
   */
  isWorkflowManaged?: boolean | null;
  /** True when the operator explicitly withdrew this task (#875) — mirrors StagnationInput.manuallyWithdrawn. */
  manuallyWithdrawn?: boolean | null;
  /** False when the task's theme has auto-run disabled — mirrors detectStagnation's themeAutoRunEnabled gate. */
  themeAutoRunEnabled?: boolean | null;
  /**
   * `nowMs` minus the time the task's executions actually worked in the window
   * (see task-iteration-budget-active-clock.ts), so waits never count as
   * iterating; falls back to windowStartMs when absent.
   */
  activeClockStartMs?: number;
  /**
   * True when an implementation is finished and only its verification
   * (workflowStatus 'in_progress') or its publication / merge wait
   * (verify_done) is pending. The cost axis is deferred in these states: they
   * are the agent-free steps that turn the implement spend into a merged PR
   * or a concrete finding, and halting there strands the whole spend (task
   * 1031, 2026-09-22: $46 parked unverified; task 1060, 2026-09-24: halted
   * one minute before its PR was created, then again the minute after the PR
   * opened). The halt still fires at the next implementer dispatch — a
   * ci_repair leaves verify_done, so it is not exempt.
   */
  pendingVerification?: boolean | null;
  /**
   * The task's effective budget (per-task override, else the env budget) for
   * the cost axis. Absent → {@link iterationCostBudgetUsd}.
   */
  costBudgetUsd?: number;
}

/** ResumeCondition attached to a repeat_cause_detected/no_progress halt. */
function newHypothesisResumeCondition(note: string): ResumeCondition {
  return { requiresNewHypothesis: true, note };
}

/**
 * Evaluate a task's combined iteration budget (pure, DB-independent).
 *
 * Priority when multiple axes exceed simultaneously: time > cost > attempts >
 * repeat_cause > no_progress — only the first match is returned (see
 * task-iteration-budget.types.ts HaltReason doc).
 *
 * NOTE on repeat_cause vs no_progress and condition ②: plan.md's "進展なし
 *判定" defines condition② as "no new incident signature in the window",
 * which by construction cannot hold at the same time repeatLoop is non-null
 * (a detected repeat loop IS a new signature). repeat_cause_detected
 * therefore evaluates only conditions ①+③ (same/regressed status repeating
 * AND enough attempts) together with the repeat-loop signal itself as the
 * anomaly; no_progress evaluates the full ①+②+③ (no repeat-loop signature at
 * all — pure stagnation, not even a repeating same-cause failure).
 *
 * @param input - Task snapshot (see IterationBudgetInput). / タスクの反復予算スナップショット
 * @returns Halt decision, or shouldHalt=false when within budget / 除外条件に該当. / 停止判定
 */
export function resolveIterationBudgetState(input: IterationBudgetInput): IterationBudgetState {
  if (input.isWorkflowManaged === false) return { shouldHalt: false };
  if (input.manuallyWithdrawn) return { shouldHalt: false };
  if (input.themeAutoRunEnabled === false) return { shouldHalt: false };

  const diagnostics = {
    statusRepeatCount: input.statusRepeatCount,
    attempts: input.attemptsInWindow,
    repeatLoop: input.repeatLoop,
  };
  const elapsedMs = input.nowMs - (input.activeClockStartMs ?? input.windowStartMs);
  if (elapsedMs >= iterationTimeBudgetMs()) {
    return { shouldHalt: true, haltReason: 'budget_time_exceeded' as HaltReason, diagnostics };
  }
  const costBudget = input.costBudgetUsd ?? iterationCostBudgetUsd();
  if (input.spentUsd >= costBudget && !input.pendingVerification) {
    return { shouldHalt: true, haltReason: 'budget_cost_exceeded' as HaltReason, diagnostics };
  }
  if (input.attemptsInWindow >= iterationAttemptsBudget()) {
    return { shouldHalt: true, haltReason: 'budget_attempts_exceeded' as HaltReason, diagnostics };
  }

  const statusRepeatOk = input.statusRepeatCount >= noProgressStatusRepeatMin();
  const attemptsOk = input.attemptsInWindow >= noProgressAttemptsMin();

  if (input.repeatLoop !== null && statusRepeatOk && attemptsOk) {
    return {
      shouldHalt: true,
      haltReason: 'repeat_cause_detected' as HaltReason,
      diagnostics,
      resumeCondition: newHypothesisResumeCondition(
        `同一原因(${input.repeatLoop.cause})の反復が${input.repeatLoop.count}回検出され、進展がありません。`,
      ),
    };
  }

  if (input.repeatLoop === null && statusRepeatOk && attemptsOk) {
    return {
      shouldHalt: true,
      haltReason: 'no_progress' as HaltReason,
      diagnostics,
      resumeCondition: newHypothesisResumeCondition(
        '一定回数の試行を重ねても状態が進展していません。',
      ),
    };
  }

  return { shouldHalt: false };
}
