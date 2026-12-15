/**
 * workflow-runner.plan-gates.test-support
 *
 * The doubles for what the plan approval gates call during a WorkflowRunner pass:
 * transition records, notifications, the operator-decision check and the
 * plan-growth gate. Contains no tests; the database mock stays with the caller.
 */
import { mock } from 'bun:test';

/** Transitions the plan-hold gates recorded during the current test. */
export const recordedTransitions: Array<{ cause: string; metadata: Record<string, unknown> }> = [];

/** The question the runner raises for a conflicting plan (task 1870). */
export const raiseDecisionQuestionMock = mock(() => Promise.resolve(true));

/** The growth gate passes without content, so no plan baseline is recorded. */
export const evaluatePlanGrowthMock = mock((_taskId: number, _options: unknown) =>
  Promise.resolve({ verdict: 'pass' as const, content: null }),
);

/**
 * Register the gate module mocks. Call before the runner is imported.
 *
 * @param fixtures - Read on every call, so a test may change it later. / 呼び出しのたびに読む値
 * @param onGrowthJudged - Runs when the growth gate is asked, just before the approval. / 承認直前の準備
 */
export function registerPlanGateMocks(
  fixtures: { decisionStatus: 'pass' | 'conflict' | 'hold' },
  onGrowthJudged: () => void,
): void {
  // The plan-hold modules stay real: they read the caller's prisma mock (an unmocked
  // database would open a real connection, #1208). Only their side effects are doubled.
  mock.module('./transition-recorder', () => ({
    recordTransition: mock((input: { cause: string; metadata: Record<string, unknown> }) => {
      recordedTransitions.push(input);
      return Promise.resolve();
    }),
  }));

  mock.module('./auto-run/auto-run-notifications-shared', () => ({
    notifyOnce: mock(() => Promise.resolve()),
    taskLabel: mock(() => Promise.resolve('task')),
  }));

  mock.module('./plan-decision', () => ({
    buildOperatorDecisionSection: () => '',
    collectOperatorDecisions: () => Promise.resolve([]),
    evaluatePlanDecisions: () => Promise.resolve({ status: fixtures.decisionStatus }),
    PLAN_DECISION_CHECKED_CAUSE: 'plan_decision_checked',
    PLAN_DECISION_OVERRIDE_CAUSE: 'plan_decision_override',
    applyPlanDecisionAnswer: () => Promise.resolve(null),
    raiseDecisionQuestion: raiseDecisionQuestionMock,
    PLAN_DECISION_QUESTION_CAUSE: 'plan_decision_conflict_question',
  }));

  // The growth verdict has its own tests under plan-growth/; the real gate would
  // read rows the runner tests do not arrange and stop before the approval.
  mock.module('./plan-growth/plan-growth-gate', () => ({
    PLAN_GROWTH_HOLD_CAUSE: 'plan_growth_hold',
    MAX_CARVE_OUTS: 2,
    evaluatePlanGrowth: (taskId: number, options: unknown) => {
      onGrowthJudged();
      return evaluatePlanGrowthMock(taskId, options);
    },
  }));
}
