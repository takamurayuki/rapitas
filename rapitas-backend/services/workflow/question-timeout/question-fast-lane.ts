/**
 * Question Fast Lane
 *
 * How long one waiting question must go unanswered before the timeout pass may
 * handle it: the short wait when it only asks whether to adopt the rewritten
 * completion criteria, the configured wait otherwise. Pure; NOT responsible for
 * deciding whether the question may be adopted (question-timeout-classify.ts
 * still refuses protected paths, marked options and a stopped theme).
 *
 * NOTE: Measured on the answer records of 2026-12-02 to 12-10: all 81 answers to
 * this question that had a recommendation took it, against 424 of 440 for design
 * questions. Only the kind with no overturned recommendation gets the short wait.
 */
import { parseQuestionOptionsBlock } from '../question-options-parser';
import { CRITERIA_OPTION, CRITERIA_QUESTION_ID } from '../research-criteria-question';
import { VERIFY_ROUNDS_QUESTION_ID } from '../verify-rounds-causes';
import { PLAN_DECISION_QUESTION_ID } from '../plan-decision/plan-decision-causes';

/** Wait for a criteria-only question; above the reconciler's two-minute settle window. */
export const FAST_LANE_WAIT_MS = 3 * 60_000;

/**
 * Wait for the plan-decision question, however short the configured wait is.
 *
 * NOTE: Its recommendation is a fixed "revise" and 23 of 34 answers chose "keep"
 * (2026-12-02 to 12-10). Adopting it quickly would redo plans that were fine.
 * TODO: Remove once the judge picks the recommendation from its evidence (task 1915).
 */
export const PLAN_DECISION_WAIT_MS = 15 * 60_000;

/**
 * The wait that applies to one question.md.
 *
 * @param content - question.md body. / 質問の本文
 * @param configuredMs - The configured wait. / 設定された待ち時間
 * @returns The wait to apply to this question. / 適用する待ち時間
 */
export function questionWaitMs(content: string, configuredMs: number): number {
  const block = parseQuestionOptionsBlock(content);
  const questions = block?.questions ?? [];
  if (questions.some((q) => q.id === PLAN_DECISION_QUESTION_ID)) {
    return Math.max(configuredMs, PLAN_DECISION_WAIT_MS);
  }
  // NOTE: task 1953 — the many-rounds question is adopted after exactly three minutes, however
  // short or long the configured wait is. A shorter configured wait would not leave a person
  // the three minutes the spec promises.
  if (questions.length > 0 && questions.every((q) => q.id === VERIFY_ROUNDS_QUESTION_ID)) {
    return FAST_LANE_WAIT_MS;
  }
  const criteriaOnly =
    questions.length > 0 &&
    questions.every((q) => {
      if (q.id !== CRITERIA_QUESTION_ID || q.recommended !== CRITERIA_OPTION.adopt) return false;
      const adopt = q.options.find((o) => o.key === CRITERIA_OPTION.adopt);
      return (
        !!adopt &&
        adopt.requiresOperatorAction !== true &&
        adopt.mutatesGate !== true &&
        adopt.planRevision !== true
      );
    });
  return criteriaOnly ? Math.min(configuredMs, FAST_LANE_WAIT_MS) : configuredMs;
}
