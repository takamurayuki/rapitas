/**
 * file-split-causes
 *
 * Transition causes of the plan-stage size check and of the split by file
 * count (#1632). No dependencies, so the answer dispatch can import it
 * statically.
 */

/** Transition causes of the check after the first plan. */
export const TASK_FIT_PLAN_CAUSES = {
  judged: 'task_fit_plan_judged',
  // NOTE: requirement-replan-guard.ts keeps the same string; change both.
  rollback: 'task_fit_plan_split_rollback',
  resaveBlocked: 'superseded_plan_resave_blocked',
} as const;

/** Transition causes of the split by file count. */
export const FILE_SPLIT_CAUSES = {
  question: 'task_fit_file_split_question',
  researchJudged: 'task_fit_file_judged',
} as const;

/** Marks a judgement made from the files, not from reported purposes. */
export const FILE_SPLIT_BASIS = 'file_count_and_subsystems';
