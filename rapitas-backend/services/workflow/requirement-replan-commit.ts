/**
 * requirement-replan-commit
 *
 * Atomic admission and audit for a server-reviewed replan: the public entry points. Never
 * dispatches agents. The transaction itself lives in requirement-replan-decision.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { isExpectedReplanHold } from './requirement-replan-policy';
import type { ReplanReviewResult } from './requirement-replan-review';
import { RequirementReplanHeldError } from '../../middleware/error-handler';
import { onTaskCompleted } from '../notes/deliverables/deliverable-completion';
import { commitReviewedDecision } from './requirement-replan-decision';

export {
  REQUIREMENT_REPLAN_CAUSE,
  parseStoredRequirementArray,
} from './requirement-replan-decision';
export { REQUIREMENT_REPLAN_EXHAUSTED_CAUSE } from './requirement-replan-exhausted';

/**
 * The review must be produced by the server, never deserialized from an API caller.
 * All reads, CAS, and the budget-bearing audit row share one serializable transaction.
 * A DB failure propagates and rolls back; callers must not continue to completion.
 */
export async function commitRequirementReplan(
  db: PrismaClient,
  taskId: number,
  evaluatedUpdatedAt: Date,
  review: ReplanReviewResult,
): Promise<{ committed: boolean; reason: string }> {
  return commitReviewedDecision(db, taskId, evaluatedUpdatedAt, review);
}

/** Server-held review receipt; never accept this structure from an HTTP caller. */
export interface CompletionReviewReceipt {
  taskId: number;
  executionId: number | null;
  evaluatedUpdatedAt: Date;
  review: ReplanReviewResult;
}

/** Advance only the reviewed verify version and return its exact new DB version. */
export async function advanceReviewedVerify(
  db: PrismaClient,
  receipt: CompletionReviewReceipt,
): Promise<CompletionReviewReceipt> {
  if (receipt.review.verdict.kind !== 'no_mismatch') throw new Error('Review is not passing');
  const result = await commitReviewedDecision(
    db,
    receipt.taskId,
    receipt.evaluatedUpdatedAt,
    receipt.review,
    {
      cause: 'verify_review_admitted',
      executionId: receipt.executionId,
    },
  );
  if (!result.committed || !result.updatedAt)
    throw new Error(`Reviewed verify transition held: ${result.reason}`);
  return { ...structuredClone(receipt), evaluatedUpdatedAt: result.updatedAt };
}

/** Call only after the existing quality, commit, PR and merge gates succeeded. */
export async function completeReviewedTask(
  db: PrismaClient,
  receipt: CompletionReviewReceipt,
  completion: {
    cause: 'verify_passed' | 'verify_no_change_confirmed' | 'conflict_resolution_completed';
    sessionId?: number;
  },
): Promise<{ committed: boolean; reason: string }> {
  if (receipt.review.verdict.kind !== 'no_mismatch')
    return { committed: false, reason: 'review_not_passing' };
  // Dynamic import: a static one would pull config/database into every importer of this module.
  const noChange =
    completion.cause === 'verify_no_change_confirmed'
      ? await import('../memory/concern-no-change')
      : null;
  // Announced BEFORE the commit so a promotion cycle cannot slip between it and the closure.
  const release = noChange?.beginNoChangeClosure();
  try {
    const result = await commitReviewedDecision(
      db,
      receipt.taskId,
      receipt.evaluatedUpdatedAt,
      receipt.review,
      { ...completion, executionId: receipt.executionId },
    );
    if (result.committed) {
      onTaskCompleted(receipt.taskId, 'workflow_verify', { recorded: true, db });
      await noChange?.closeConcernsForNoChangeTask(db, receipt.taskId);
    }
    return result;
  } finally {
    release?.();
  }
}

/** Read-only admission immediately before external work; final completion must recheck. */
export async function assertReviewedTaskCurrent(
  db: PrismaClient,
  receipt: CompletionReviewReceipt,
): Promise<void> {
  if (receipt.review.verdict.kind !== 'no_mismatch') throw new Error('Review is not passing');
  const result = await commitReviewedDecision(
    db,
    receipt.taskId,
    receipt.evaluatedUpdatedAt,
    receipt.review,
    {
      cause: 'verify_side_effect_check',
      executionId: receipt.executionId,
    },
  );
  if (result.reason !== 'review_current') {
    // NOTE (task #1041): stale_task / execution_superseded / review_in_progress
    // etc. are the same expected state guards status-transition.ts already
    // classifies via isExpectedReplanHold (#961, #1023) — a concurrent update
    // between review-admission and this side-effect check, not a crash.
    // Throwing RequirementReplanHeldError (AppError) here too keeps this
    // second call site from double-logging the same held state as ERROR
    // (see middleware/error-handler.ts and workflow-handlers-files.ts).
    if (isExpectedReplanHold(result.reason)) {
      throw new RequirementReplanHeldError(result.reason);
    }
    throw new Error(`Reviewed external work held: ${result.reason}`);
  }
}
