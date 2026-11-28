/**
 * budget-dispatch-guard
 *
 * The one check every model launch that went through role routing passes
 * right before it starts (orchestrator, manual execute, provider switch):
 * sends the budget notices the task is due, and stops a review role whose
 * budget-capped model is below the implementer's tier BEFORE it runs. Not
 * responsible for the cap (task-budget.ts), the after-run eligibility gate
 * (verifier-eligibility.ts) or resuming (task-budget-override.ts).
 *
 * Why before launch. Task 1568 (2026-11-27) was capped at economy, its
 * verifier ran on a standard model under a premium implementer, and only then
 * was it held as ineligible — the verify spend bought nothing. Stopping here
 * costs nothing and a raised budget resumes straight into the verifier.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { resolveTaskBudgetCap, type TaskBudgetState } from './task-budget';
import { reportBudgetHoldNotice, reportBudgetStageNotices } from './task-budget-notice';
import { recordTransition } from './transition-recorder';
import { REVIEW_ROLES } from './review-floor';
import { judgeModelForReview } from './verifier-model-eligibility';

const log = createLogger('workflow:budget-dispatch-guard');

/** Task.haltReason written when a verifier is stopped before launch. */
export const BUDGET_VERIFIER_TIER_HOLD = 'budget_verifier_tier_hold';

/** Transition cause recorded with that halt. */
export const BUDGET_VERIFIER_TIER_HELD_CAUSE = 'budget_verifier_tier_held';

/** Input of {@link guardBudgetBeforeDispatch}. */
export interface BudgetGuardInput {
  taskId: number;
  role: string;
  /** Model about to launch; null when the CLI's default model runs. */
  modelId: string | null;
  /** `routed` went through role routing (and its budget cap); `explicit` did not. */
  modelSource: 'routed' | 'explicit';
  source: 'orchestrator' | 'manual' | 'provider_reroute';
}

/** Outcome of {@link guardBudgetBeforeDispatch}. */
export type BudgetGuardResult =
  | { proceed: true }
  | { proceed: false; reason: typeof BUDGET_VERIFIER_TIER_HOLD; detail: string };

const PROCEED: BudgetGuardResult = { proceed: true };

/** A hold the guard decided on, before it is written. */
interface HoldPlan {
  modelId: string;
  executorModelId: string | null;
  detail: string;
}

/**
 * Decide whether the launch must be stopped: only a routed review role under
 * a budget cap whose model is below the executor. Other ineligibility (an
 * unregistered model) is not budget-caused and stays with the after-run gate.
 */
async function planHold(input: BudgetGuardInput, state: TaskBudgetState): Promise<HoldPlan | null> {
  if (input.modelSource !== 'routed' || !REVIEW_ROLES.has(input.role) || !state.capTier) {
    return null;
  }
  if (!input.modelId) {
    log.info(
      { taskId: input.taskId, role: input.role },
      '[budget-guard] review role under a budget cap runs the CLI default model — left to the after-run gate',
    );
    return null;
  }
  const { resolveExecutor } = await import('../ai/model-tier-table/executor-model');
  const executor = await resolveExecutor(input.taskId);
  const verdict = judgeModelForReview(input.role, input.modelId, executor);
  if (verdict.ok || verdict.kind !== 'below_executor') return null;
  return { modelId: input.modelId, executorModelId: executor.modelId, detail: verdict.reason };
}

/**
 * Check a launch against the task's budget right before it starts.
 *
 * Fails OPEN on any unexpected error — a broken guard must not stop every
 * task, and the after-run eligibility gate still holds an ineligible verdict.
 * Once the halt is written, though, the answer is a stop whatever follows.
 *
 * @param input - The launch about to happen / これから起動するもの
 * @returns proceed, or the stop and its reason / 起動してよいか、停止理由
 */
export async function guardBudgetBeforeDispatch(
  input: BudgetGuardInput,
): Promise<BudgetGuardResult> {
  let state: TaskBudgetState;
  let workflowStatus: string | null = null;
  let hold: HoldPlan | null;
  try {
    state = await resolveTaskBudgetCap(input.taskId);
    if (state.spendUnknown || !(state.budgetUsd > 0)) return PROCEED;
    const task = await prisma.task
      .findUnique({ where: { id: input.taskId }, select: { workflowStatus: true } })
      .catch(() => null);
    workflowStatus = task?.workflowStatus ?? null;
    hold = await planHold(input, state);
    const routedLaunch =
      !hold && input.modelSource === 'routed'
        ? { launch: { role: input.role, modelId: input.modelId } }
        : {};
    await reportBudgetStageNotices({
      taskId: input.taskId,
      spentUsd: state.spentUsd,
      budgetUsd: state.budgetUsd,
      workflowStatus,
      ...routedLaunch,
    });
    if (!hold) return PROCEED;
  } catch (err) {
    log.warn({ err, taskId: input.taskId }, '[budget-guard] guard failed — launching anyway');
    return PROCEED;
  }
  return writeHold(input, state, workflowStatus, hold);
}

/** Write the halt (CAS on haltReason: null), then its record and notice. */
async function writeHold(
  input: BudgetGuardInput,
  state: TaskBudgetState,
  workflowStatus: string | null,
  hold: HoldPlan,
): Promise<BudgetGuardResult> {
  const stop: BudgetGuardResult = {
    proceed: false,
    reason: BUDGET_VERIFIER_TIER_HOLD,
    detail: hold.detail,
  };
  const note =
    `予算による格下げで ${input.role} が実装役の格を下回るため、起動前に停止した（${hold.detail}）。` +
    `POST /workflow/tasks/${input.taskId}/budget-override で上限を上げると検証から再開する。`;
  let count: number;
  try {
    ({ count } = await prisma.task.updateMany({
      where: { id: input.taskId, haltReason: null },
      data: {
        haltReason: BUDGET_VERIFIER_TIER_HOLD,
        haltedAt: new Date(),
        resumeCondition: JSON.stringify({ requiresNewHypothesis: false, note }),
      },
    }));
  } catch (err) {
    log.warn({ err, taskId: input.taskId }, '[budget-guard] halt write failed — launching anyway');
    return PROCEED;
  }
  // count 0: another halt (cost, jury, review) got there first. It already
  // stops the task, so do not launch and do not overwrite its reason.
  if (count === 0) return stop;

  log.warn(
    { taskId: input.taskId, role: input.role, model: hold.modelId, source: input.source },
    '[budget-guard] review role downgraded below the implementer by the budget — stopped before launch',
  );
  const status = workflowStatus ?? 'in_progress';
  await recordTransition({
    taskId: input.taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause: BUDGET_VERIFIER_TIER_HELD_CAUSE,
    metadata: {
      role: input.role,
      model: hold.modelId,
      executorModel: hold.executorModelId,
      spentUsd: state.spentUsd,
      budgetUsd: state.budgetUsd,
      resumeStatus: 'in_progress',
      source: input.source,
      detail: hold.detail,
    },
  }).catch((err: unknown) =>
    log.warn({ err, taskId: input.taskId }, '[budget-guard] hold transition write failed'),
  );
  await reportBudgetHoldNotice({
    taskId: input.taskId,
    spentUsd: state.spentUsd,
    budgetUsd: state.budgetUsd,
    workflowStatus,
    role: input.role,
    modelId: hold.modelId,
    executorModelId: hold.executorModelId,
    detail: hold.detail,
  }).catch((err: unknown) =>
    log.warn({ err, taskId: input.taskId }, '[budget-guard] hold notice failed'),
  );
  return stop;
}
