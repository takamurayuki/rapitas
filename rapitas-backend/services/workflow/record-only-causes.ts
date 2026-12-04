/**
 * record-only-causes
 *
 * WorkflowTransition causes that keep a fact on record without being a workflow
 * step: readers of "the latest transition" must skip them. Dependency-free apart
 * from the plan/decision identifiers, so any reader can import it.
 */
import { TASK_DESCRIPTION_UPDATED_CAUSE } from './plan-decision/plan-decision-causes';

/** Why the auto-merge watcher did not merge a CI-green PR on a pass (task 1741). */
export const AUTO_MERGE_HELD_CAUSE = 'auto_merge_held';

/**
 * Use as `NOT: { cause: { in: RECORD_ONLY_TRANSITION_CAUSES } }`.
 * NOTE: a mutable `string[]` because Prisma's `in` filter rejects readonly arrays.
 */
export const RECORD_ONLY_TRANSITION_CAUSES: string[] = [
  TASK_DESCRIPTION_UPDATED_CAUSE,
  AUTO_MERGE_HELD_CAUSE,
];
