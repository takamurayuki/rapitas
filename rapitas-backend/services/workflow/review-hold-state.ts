/**
 * review-hold-state
 *
 * Reads and clears the "awaiting a human review decision" hold (review-hold.ts
 * writes it). A hold sits at the status its gate evaluated: `in_progress` for
 * a verify.md still under review (task 1687), `verify_done` for holds written
 * before that or from a task that had already passed. Clearing an override of
 * an `in_progress` hold also moves the task to `verify_done` — the human's
 * decision stands in for the passing review. Not responsible for writing the
 * hold nor for what happens after the resolution (review-hold-resolve.ts).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import type { ReviewFinding } from '../agents/verification/review-findings';
import type { ReviewHoldReason } from '../agents/verification/jury-seat-types';
import { appendHoldEvent, parseHoldMetadata, type OverrideTarget } from './review-hold-records';

const log = createLogger('workflow:review-hold');

/** Task.haltReason value of a review hold. */
export const REVIEW_HOLD_HALT_REASON = 'awaiting_review_decision';

/** Transition cause recorded when a task is parked for a human review decision. */
export const REVIEW_HOLD_CAUSE = 'adversarial_review_awaiting_human';

/** Transition cause recorded when a human resolves the hold. */
export const REVIEW_HOLD_RESOLVED_CAUSE = 'adversarial_review_hold_resolved';

/**
 * Transition cause recorded when an override of an `in_progress` hold moves
 * the task to `verify_done`. Deliberately not `verify_review_admitted`: that
 * cause lifts a late-fail merge hold (late-fail-verify/state.ts), and a human
 * override must not loosen that condition.
 */
export const REVIEW_OVERRIDE_ADVANCED_CAUSE = 'verify_review_override_advanced';

/** Workflow statuses a review hold may sit at. */
export const HELD_WORKFLOW_STATUSES = ['in_progress', 'verify_done'] as const;

/** Workflow status a review hold sits at. */
export type HeldWorkflowStatus = (typeof HELD_WORKFLOW_STATUSES)[number];

/** What a human may do with a held review. */
export type ReviewHoldAction = 'accept' | 'override';

/** Why the task is held and what the review found, as recorded. */
export interface ReviewHoldDetails {
  reason: ReviewHoldReason;
  detail: string;
  findings: ReviewFinding[];
  severity?: number;
  /** Criteria revision when the hold was written (absent on holds older than design 4.5). */
  criteriaRevision?: string;
  /** Workflow status the hold sits at (absent = `verify_done`, the pre-1687 shape). */
  heldAt?: HeldWorkflowStatus;
}

/** A review-hold read: held, confirmed not held, or not known (read failed). */
export type ReviewHoldProbe =
  | { state: 'held'; hold: ReviewHoldDetails }
  | { state: 'clear' }
  | { state: 'unknown' };

// A Record so a new ReviewHoldReason cannot be added without being listed here.
const KNOWN_HOLD_REASONS: Record<ReviewHoldReason, true> = {
  jury_unavailable_high_risk: true,
  unresolved_dispute: true,
  ineligible_verifier: true,
  jury_wait_unresolved_findings: true,
  jury_wait_expired: true,
};

function readHoldReason(value: unknown): ReviewHoldReason {
  return typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(KNOWN_HOLD_REASONS, value)
    ? (value as ReviewHoldReason)
    : 'jury_unavailable_high_risk';
}

function isHeldStatus(s: string | null | undefined): s is HeldWorkflowStatus {
  return s === 'in_progress' || s === 'verify_done';
}

/**
 * Read the current hold, keeping "not held" apart from "could not read" —
 * completion paths must refuse on `unknown`. Never throws.
 * @param taskId - Task id / タスクID
 * @returns The hold, `clear`, or `unknown` on a read failure / 保留・保留なし・確認不能
 */
export async function probeReviewHold(taskId: number): Promise<ReviewHoldProbe> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { haltReason: true, workflowStatus: true },
    });
    const heldAt = task?.workflowStatus;
    if (task?.haltReason !== REVIEW_HOLD_HALT_REASON || !isHeldStatus(heldAt)) {
      return { state: 'clear' };
    }
    const row = await prisma.workflowTransition.findFirst({
      where: { taskId, cause: REVIEW_HOLD_CAUSE },
      orderBy: { createdAt: 'desc' },
      select: { metadata: true },
    });
    const m = parseHoldMetadata(row?.metadata);
    const hold: ReviewHoldDetails = {
      reason: readHoldReason(m.holdReason),
      detail: typeof m.detail === 'string' ? m.detail : '',
      findings: Array.isArray(m.findings) ? (m.findings as ReviewFinding[]) : [],
      ...(typeof m.severity === 'number' ? { severity: m.severity } : {}),
      ...(typeof m.criteriaRevision === 'string' && m.criteriaRevision
        ? { criteriaRevision: m.criteriaRevision }
        : {}),
      heldAt,
    };
    return { state: 'held', hold };
  } catch (err) {
    log.warn({ err, taskId }, '[review-hold] Hold read failed');
    return { state: 'unknown' };
  }
}

/**
 * The current hold, or null when not held OR unreadable (display / resolve callers).
 * @param taskId - Task id / タスクID
 * @returns Hold details from the latest hold transition / 保留の内容
 */
export async function readReviewHold(taskId: number): Promise<ReviewHoldDetails | null> {
  const p = await probeReviewHold(taskId);
  return p.state === 'held' ? p.hold : null;
}

/**
 * Clear the review hold (CAS on the hold itself) and record who resolved it
 * and how. Only the review hold is cleared — a different halt is untouched.
 * The release and the resolution record share one transaction; when the record
 * cannot be written the hold stays. An override of a hold at `in_progress` also
 * moves the task to `verify_done` there and records
 * {@link REVIEW_OVERRIDE_ADVANCED_CAUSE}.
 *
 * @param p.taskId - Held task / 保留中のタスク
 * @param p.action - accept | override / 解消操作
 * @param p.resolvedBy - Who resolved it (audit) / 解消した人
 * @param p.note - Optional note / 任意のメモ
 * @param p.hold - The hold being resolved / 解消する保留
 * @param p.target - What an override covers; completion paths honour the override only while it still matches / 上書きの対象
 * @returns True when this call cleared the hold / この呼び出しで解除したら true
 */
export async function clearReviewHold(p: {
  taskId: number;
  action: ReviewHoldAction;
  resolvedBy: string;
  note?: string;
  hold: ReviewHoldDetails;
  target?: OverrideTarget;
}): Promise<boolean> {
  const heldAt: HeldWorkflowStatus = p.hold.heldAt ?? 'verify_done';
  const advance = p.action === 'override' && heldAt === 'in_progress';
  const where = { id: p.taskId, workflowStatus: heldAt, haltReason: REVIEW_HOLD_HALT_REASON };
  const release = { haltReason: null, haltedAt: null, resumeCondition: null };
  const toStatus = advance ? 'verify_done' : heldAt;
  const resolution = (cause: string, from: string, metadata: Record<string, unknown>) => ({
    taskId: p.taskId,
    fromStatus: from,
    toStatus,
    actor: 'user',
    cause,
    phase: 'verify',
    metadata: JSON.stringify(metadata),
  });
  // NOTE: The release and its resolution record commit together (task 1845):
  // an eligibility inquiry detects a release by that record's id, so a release
  // without one would let a stale inquiry park the task again.
  const cleared = await prisma
    .$transaction(
      async (tx) => {
        const changed = await tx.task.updateMany({
          where,
          data: advance ? { ...release, workflowStatus: 'verify_done' } : release,
        });
        if (changed.count !== 1) return changed;
        if (advance) {
          await tx.workflowTransition.create({
            data: resolution(REVIEW_OVERRIDE_ADVANCED_CAUSE, heldAt, {
              resolvedBy: p.resolvedBy,
              holdReason: p.hold.reason,
            }),
          });
        }
        await tx.workflowTransition.create({
          data: resolution(REVIEW_HOLD_RESOLVED_CAUSE, toStatus, {
            action: p.action,
            resolvedBy: p.resolvedBy,
            holdReason: p.hold.reason,
            ...(p.note ? { note: p.note } : {}),
            ...(p.target ? { binding: p.target } : {}),
          }),
        });
        return changed;
      },
      { isolationLevel: 'Serializable' },
    )
    .catch((err: unknown) => {
      log.warn({ err, taskId: p.taskId }, '[review-hold] Clear write failed');
      return { count: 0 };
    });
  if (cleared.count === 0) return false;
  await appendHoldEvent('review_hold_resolved', p.taskId, {
    action: p.action,
    resolvedBy: p.resolvedBy,
    holdReason: p.hold.reason,
    ...(p.note ? { note: p.note } : {}),
  });
  return true;
}
