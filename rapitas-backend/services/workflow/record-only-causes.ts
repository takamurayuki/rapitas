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
 * Plan auto-approve stood in for a person's approval of a protected-path PR;
 * the metadata names the PR, head and files (2026-12-05).
 */
export const PROTECTED_AUTO_APPROVED_CAUSE = 'protected_auto_approved';

/** An any-scoped task started waiting for a solo start (task 1777). */
export const SOLO_WAIT_STARTED_CAUSE = 'solo_wait_started';
/** That wait ended; the reason is in the row's metadata (task 1777). */
export const SOLO_WAIT_ENDED_CAUSE = 'solo_wait_ended';

/**
 * Use as `NOT: { cause: { in: RECORD_ONLY_TRANSITION_CAUSES } }`.
 * NOTE: a mutable `string[]` because Prisma's `in` filter rejects readonly arrays.
 */
export const RECORD_ONLY_TRANSITION_CAUSES: string[] = [
  TASK_DESCRIPTION_UPDATED_CAUSE,
  AUTO_MERGE_HELD_CAUSE,
  PUBLISH_OUTAGE_WAIT_CAUSE,
  PUBLISH_OUTAGE_CLOSED_CAUSE,
  PROTECTED_AUTO_APPROVED_CAUSE,
  SOLO_WAIT_STARTED_CAUSE,
  SOLO_WAIT_ENDED_CAUSE,
];

/**
 * Watcher records after which the merge stays stopped. The UI words them 自動マージ保留 and the
 * incremental task fetch resends a task that records one (task 2350).
 */
export const MERGE_STOPPED_CAUSES: string[] = [
  'auto_merge_exhausted',
  'auto_merge_blocked',
  'auto_merge_conflict_filed',
];

/**
 * Auto-merge watcher records written while the PR still waits for CI to finish
 * (a re-run or a branch update is in flight, or the only failures are the
 * base branch's). Display readers skip them when asking "is this task waiting
 * for CI?"; stuck holds (blocked, exhausted, conflict) are deliberately absent.
 * NOTE: the slot-scheduling readers (awaiting-ci-lookup.ts), the claim check and the card
 * display all skip these through NOT_CI_WAIT_SKIPPED, so they cannot disagree (task 1823).
 */
export const CI_WAIT_CONTINUING_CAUSES: string[] = [
  'auto_merge_ci_inherited_hold',
  'auto_merge_update_branch_attempted',
  'auto_merge_env_failure_rerun',
  'auto_merge_cancelled_rerun',
  'auto_merge_conflict_local_merged',
];

/** Every cause a "is the task waiting for CI?" reader skips: record-only plus continuing. */
export const CI_WAIT_SKIPPED_CAUSES: string[] = [
  ...RECORD_ONLY_TRANSITION_CAUSES,
  ...CI_WAIT_CONTINUING_CAUSES,
];

/** Where-fragment for the CI-wait readers: skips record-only and continuing rows. */
export const NOT_CI_WAIT_SKIPPED = { NOT: { cause: { in: CI_WAIT_SKIPPED_CAUSES } } };

/** Where-fragment that skips every record-only row. */
export const NOT_RECORD_ONLY = { NOT: { cause: { in: RECORD_ONLY_TRANSITION_CAUSES } } };
