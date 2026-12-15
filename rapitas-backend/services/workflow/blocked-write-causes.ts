/**
 * blocked-write-causes
 *
 * WorkflowTransition causes recorded when the execution post-processing, verification gate,
 * manual-update, probe and requirement-review paths block a task. Not responsible for the write (blocked-task-write).
 */

/** The agent stopped to wait for user input. */
export const EXECUTION_WAITING_FOR_INPUT_CAUSE = 'execution_waiting_for_input';

/** The run reported success with neither a diff nor planning artifacts. */
export const EXECUTION_EMPTY_DIFF_CAUSE = 'execution_empty_diff';

/** Code changed without a saved plan.md. */
export const EXECUTION_MISSING_PLAN_CAUSE = 'execution_missing_plan';

/** Code changed while plan.md was still unapproved. */
export const EXECUTION_PLAN_UNAPPROVED_CAUSE = 'execution_plan_unapproved';

/** The run reported success but its output carries failure markers. */
export const EXECUTION_FAILURE_MARKERS_CAUSE = 'execution_failure_markers';

/** A research run produced no report. */
export const RESEARCH_NO_OUTPUT_CAUSE = 'research_no_output';

/** A research report failed quality validation. */
export const RESEARCH_REPORT_REJECTED_CAUSE = 'research_report_rejected';

/** The verification gate failed, or the verifier could not complete. */
export const VERIFICATION_GATE_BLOCKED_CAUSE = 'verification_gate_blocked';

/** `PATCH /tasks/:id` set the status to blocked. */
export const MANUAL_BLOCK_TASK_UPDATE_CAUSE = 'manual_block_task_update';

/** A copilot chat command set the status to blocked. */
export const MANUAL_BLOCK_COPILOT_CAUSE = 'manual_block_copilot';

/** An MCP tool call set the status to blocked. */
export const MANUAL_BLOCK_MCP_CAUSE = 'manual_block_mcp';

/** A batch request set the status to blocked. */
export const MANUAL_BLOCK_BATCH_CAUSE = 'manual_block_batch';

/** A requirement review ended without a usable result and was parked for a person. */
export const REQUIREMENT_REVIEW_INTERVENTION_CAUSE = 'requirement_review_intervention';

/** A preflight probe target failed permanently before a phase run. */
export const PROBE_PERMANENT_FAILURE_CAUSE = 'probe_permanent_failure';
