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

/** A publication that failed during a GitHub outage and will be redone (task 1732). */
export const PUBLISH_OUTAGE_WAIT_CAUSE = 'publish_outage_wait';

/** The waiting publication is over (published, nothing to publish, or not an outage). */
export const PUBLISH_OUTAGE_CLOSED_CAUSE = 'publish_outage_closed';

/**
 * Use as `NOT: { cause: { in: RECORD_ONLY_TRANSITION_CAUSES } }`.
 * NOTE: a mutable `string[]` because Prisma's `in` filter rejects readonly arrays.
 */
export const RECORD_ONLY_TRANSITION_CAUSES: string[] = [
  TASK_DESCRIPTION_UPDATED_CAUSE,
  AUTO_MERGE_HELD_CAUSE,
  PUBLISH_OUTAGE_WAIT_CAUSE,
  PUBLISH_OUTAGE_CLOSED_CAUSE,
];
