/**
 * Delivery table
 *
 * The one place that maps how a task's work is delivered (PR with auto-merge,
 * PR left to a human, commit only, nothing automatic) to the post-verify state
 * a card or badge names. Adding a delivery means adding one row. Not
 * responsible for deciding which row applies (post-verify-state.ts) or for
 * words: the UI picks wording from the state codes.
 *
 * NOTE: Value imports from automation-policy are avoided on purpose — many tests
 * replace that module whole, and a missing export drops the whole test file.
 */
import type { LandingMode } from '../automation-policy';

export type { LandingMode };

/** The coarse states after a passed diff review. */
export const POST_VERIFY_STATES = [
  'pr_preparing',
  'ci_waiting',
  'committing',
  'pr_created_manual_merge',
  'done',
  'done_manual_commit',
  'auto_merge_stopped',
] as const;
export type PostVerifyState = (typeof POST_VERIFY_STATES)[number];

/** Whether the UI should show a "working" mark for the state. */
export const POST_VERIFY_RUNNING: Record<PostVerifyState, boolean> = {
  pr_preparing: true,
  ci_waiting: true,
  committing: true,
  pr_created_manual_merge: false,
  done: false,
  done_manual_commit: false,
  auto_merge_stopped: false,
};

/** The three moments of a publication a delivery answers for. */
export interface DeliveryRow {
  /** The publication is running and no PR exists yet. */
  inFlight: PostVerifyState;
  /** The publication is running and the PR was created. */
  afterPrCreated: PostVerifyState;
  /** The publication ended as passed. */
  afterSettle: PostVerifyState;
}

export const DELIVERY_TABLE: Record<LandingMode, DeliveryRow> = {
  merge: { inFlight: 'pr_preparing', afterPrCreated: 'ci_waiting', afterSettle: 'ci_waiting' },
  pr: {
    inFlight: 'pr_preparing',
    afterPrCreated: 'pr_created_manual_merge',
    afterSettle: 'pr_created_manual_merge',
  },
  commit: { inFlight: 'committing', afterPrCreated: 'committing', afterSettle: 'done' },
  none: {
    inFlight: 'done_manual_commit',
    afterPrCreated: 'done_manual_commit',
    afterSettle: 'done_manual_commit',
  },
};

/** Used when nothing says how the task is delivered (old tasks, zero records). */
export const DEFAULT_DELIVERY: LandingMode = 'merge';

/**
 * @param requested - The automation flags that actually took effect / 実際に効いたフラグ
 * @returns The delivery they amount to (same precedence as resolveLandingMode) / 届け方
 */
export function deliveryOfRequested(requested: {
  autoCommit: boolean;
  autoCreatePR: boolean;
  autoMergePR: boolean;
}): LandingMode {
  if (requested.autoMergePR) return 'merge';
  if (requested.autoCreatePR) return 'pr';
  if (requested.autoCommit) return 'commit';
  return 'none';
}
