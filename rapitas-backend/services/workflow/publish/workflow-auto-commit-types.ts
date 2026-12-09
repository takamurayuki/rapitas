/**
 * Workflow Auto Commit — Result type
 *
 * The outcome shape of performAutoCommitAndPR, shared by its callers.
 * Not responsible for producing it (workflow-auto-commit.ts).
 */
import type { BaseSyncResult } from '../pre-pr-base-sync';
import type { HarnessDriftSyncResult } from '../harness-drift-sync';
import type { OverrideWaitMeta } from '../github-outage/publish-wait-records';
import type { PublishBinding } from './workflow-auto-commit-binding';

/** How a caller asks performAutoCommitAndPR to publish. */
export interface PublishOptions {
  /** Review-hold override: publish only this worktree + verify.md + diff. */
  binding?: PublishBinding;
  /**
   * Task 1732: set by callers that can resume. A push/PR failure during a GitHub outage is then
   * recorded as a wait instead of a failure.
   */
  outageWait?: {
    source: string;
    override?: OverrideWaitMeta;
    /** Resume only: asked right before the push / PR creation; false publishes nothing. */
    mayPublish?: () => Promise<boolean>;
  };
}

/** Outcome of each step of performAutoCommitAndPR. */
export type AutoCommitPRResult = {
  requested?: {
    autoCommit: boolean;
    autoCreatePR: boolean;
    autoMergePR: boolean;
  };
  autoCommitResult?: {
    success: boolean;
    hash?: string;
    branch?: string;
    filesChanged?: number;
    error?: string;
  };
  autoPRResult?: {
    success: boolean;
    prUrl?: string;
    prNumber?: number;
    error?: string;
    /** Masked tail of a failed push's output; never merged into `error` (it is classified). */
    pushOutput?: string;
  };
  /**
   * Pre-PR base-branch sync outcome (task 573 A). Kept as an INDEPENDENT field —
   * its detail must never be concatenated into the commit/PR error blob, or
   * merge wording could trip {@link isNoChangeCompletion} into a false
   * "no change" completion.
   */
  baseSyncResult?: BaseSyncResult;
  /**
   * Pre-gate harness sync outcome (2026-09-13): when the task branch predates
   * the runtime-verification harness, origin/<base> is merged in BEFORE the
   * gate so the runtime check can run instead of holding as UNVERIFIED. Kept
   * independent of the error blob for the same reason as baseSyncResult.
   */
  harnessSyncResult?: HarnessDriftSyncResult;
  /**
   * Pre-save stage (2026-09-13): tamper/secret screen (hard) and plan-scope
   * (advisory) evaluated on the tree BEFORE it is recorded as a local commit.
   */
  preSaveResult?: { ok: boolean; summary: string; secrets: string[]; scopeDetails?: string };
  /** HEAD the gate (or the post-sync re-gate) verified. */
  verifiedRevision?: string | null;
  /** HEAD at publication time; equals verifiedRevision whenever a PR was made. */
  publishedRevision?: string | null;
  /** Three-way verdict (task 1099): 'unknown' → draft PR only; 'fail' never reaches PR creation. */
  verdict?: 'pass' | 'fail' | 'unknown';
  autoMergeResult?: {
    success: boolean;
    mergeStrategy?: string;
    error?: string;
    deferred?: boolean;
  };
  worktreeCleanupResult?: { success: boolean; worktreePath?: string; error?: string };
  /**
   * True when the automated verification gate blocked (the agent's changes have
   * new lint/type errors). The caller MUST NOT then mark the task completed —
   * the gate already set it `blocked`.
   */
  verificationBlocked?: boolean;
  /** Infrastructure could not verify correctness; code repair is not justified. */
  verificationUnverifiable?: boolean;
  /**
   * Set when a review-hold override's binding (worktree + verify.md + diff) no
   * longer matched at commit time; nothing past that point was published.
   */
  bindingMismatch?: string;
  /**
   * Task 1732: `waiting` — the push/PR failed during a GitHub outage and will be redone.
   * `record_failed` — the wait could not be written, so nothing may treat this as published.
   */
  outageWait?: 'waiting' | 'record_failed';
  error?: string;
};
