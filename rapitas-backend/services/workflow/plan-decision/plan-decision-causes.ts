/**
 * plan-decision-causes
 *
 * Transition identifiers of the plan/decision feature. Dependency-free so the
 * resume path and the readers that skip record-only rows can use them without
 * loading the gate.
 */

/** Pause cause. Deliberately absent from the auto-answer ELIGIBLE_CAUSES. */
export const PLAN_DECISION_QUESTION_CAUSE = 'plan_decision_conflict_question';
/** Id of the one question in the options block. */
export const PLAN_DECISION_QUESTION_ID = 'PD1';
/** A person chose to keep this plan despite these decisions. */
export const PLAN_DECISION_OVERRIDE_CAUSE = 'plan_decision_override';
/**
 * A description update, kept only so decisions can be ordered in time. It is not
 * a workflow step: readers of "the latest transition" must skip it.
 */
export const TASK_DESCRIPTION_UPDATED_CAUSE = 'task_description_updated';
/** `toStatus` of that record — matches no workflow status on purpose. */
export const DESCRIPTION_RECORD_STATUS = 'description_record';
/** Every judgement of a plan against the decisions, with the decisions it was made against. */
export const PLAN_DECISION_CHECKED_CAUSE = 'plan_decision_checked';
