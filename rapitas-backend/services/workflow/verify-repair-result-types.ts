/**
 * verify-repair-result-types
 *
 * Result and grounds types of attemptVerifyRepair, split out of verify-self-repair.ts for the
 * file-size limit (task 1953). Types only; verify-self-repair.ts re-exports them.
 */
import type { RepairRoute } from './verify-repair-commit';

export interface VerifyRepairResult {
  /** True when the workflow was bounced back to implement (caller must NOT block). */
  bounced: boolean;
  /** The workflowStatus to set so the implementer re-runs (when bounced). */
  newStatus?: string;
  /** 1-based attempt number for this bounce. */
  attempt?: number;
  /**
   * True when the bounce was skipped because the workflow already moved past
   * the evaluated status (stale verdict — e.g. a re-verify passed meanwhile).
   * Callers must treat this as "do nothing": neither bounce NOR block.
   */
  stale?: boolean;
  /** True when this call already recorded its own terminal transition (non-convergence cutoff) — callers must skip their own `verify_validation_failed` record to avoid double-recording (task 705). */
  cutoffRecorded?: boolean;
  /** True when the cutoff fired because one reason came back several times in a row (task 1797). */
  repeatedReasonCutoff?: boolean;
  /** True when the fourth bounce since the plan approval was held as a question (task 1953) — callers must do nothing, like `stale`. */
  questionHeld?: boolean;
}

/** Grounds stored with the bounce, plus how the self-verify miss is filed. */
export interface VerifyRepairGrounds {
  findings?: unknown[];
  route?: RepairRoute;
  /** 'none': this rejection is not a self-verify miss (e.g. a GitHub merge conflict). */
  missGate?: 'none';
  /** Set by the answer to the many-rounds question (task 1953): the question was answered, so do not ask again. */
  roundsAnswered?: true;
}
