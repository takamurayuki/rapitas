/**
 * task-iteration-budget-state
 *
 * The pure, database-independent halt judgement over one task snapshot.
 * task-iteration-budget.ts assembles the snapshot and re-exports these.
 */
import type {
  HaltReason,
  IterationBudgetState,
  ResumeCondition,
} from './task-iteration-budget.types';
import {
  iterationTimeBudgetMs,
  iterationCostBudgetUsd,
  iterationAttemptsBudget,
  noProgressStatusRepeatMin,
  noProgressAttemptsMin,
} from './task-iteration-budget-config';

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
   * Start of the task's latest active stretch (see
   * task-iteration-budget-active-clock.ts). The time axis measures from here,
   * so wall-clock time spent unselected never counts as iterating; falls back
   * to windowStartMs when absent.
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
  if (input.spentUsd >= iterationCostBudgetUsd() && !input.pendingVerification) {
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
