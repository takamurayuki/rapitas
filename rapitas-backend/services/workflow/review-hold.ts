/**
 * review-hold
 *
 * The "awaiting a human review decision" hold: a task whose diff review could
 * not be settled (jury unavailable on a high-risk change, or a serious dispute
 * the verifier seat could not decide) is parked where its gate evaluated it —
 * `in_progress` while a saved verify.md is still under review (task 1687) —
 * instead of being bounced to the implementer or committed. Owns the hold
 * write; reading and clearing it live in review-hold-state.ts (re-exported
 * here so callers and their mocks keep one module path).
 * Not responsible for deciding THAT a review needs a human (two-seat-review.ts
 * and adversarial-diff-review.ts) nor for commit/PR itself.
 *
 * Reuses existing machinery instead of a new column (no schema change):
 *  - the iteration-budget halt columns (haltReason / haltedAt /
 *    resumeCondition): every selector, requeue and dispatch guard already
 *    refuses a task whose haltReason is set (auto-run-eligibility,
 *    requeue-unstarted-task, workflow-runner-halt-guard, ...), so a held task
 *    is not picked up again behind the human's back;
 *  - the required-merge-hold shape: a CAS write at the evaluated status plus a
 *    same-status transition carrying the reason, which is what the timeline
 *    and the desktop read.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { recordTransition, type TransitionActor } from './transition-recorder';
import { capFindingsForStorage, type ReviewFinding } from '../agents/verification/review-findings';
import type { ReviewHoldReason } from '../agents/verification/jury-seat-types';
import { appendHoldEvent } from './review-hold-records';
import { REVIEW_HOLD_HALT_REASON, REVIEW_HOLD_CAUSE } from './review-hold-state';
import type { Prisma } from '../../generated/prisma-postgres';
import type { CriteriaRevisionDb } from '../task/task-criteria-revision';
import { writeEligibilityHold } from './publish/override/override-hold-guard';
import {
  readResolutionBaseline,
  type ResolutionBaseline,
} from './publish/override/resolution-baseline';

const log = createLogger('workflow:review-hold');

export {
  REVIEW_HOLD_HALT_REASON,
  REVIEW_HOLD_CAUSE,
  REVIEW_HOLD_RESOLVED_CAUSE,
  REVIEW_OVERRIDE_ADVANCED_CAUSE,
  probeReviewHold,
  readReviewHold,
  clearReviewHold,
  type ReviewHoldAction,
  type ReviewHoldDetails,
  type ReviewHoldProbe,
  type HeldWorkflowStatus,
} from './review-hold-state';

/** Task.status values a hold may be written over (a live, unfinished task). */
const HOLDABLE_STATUSES = ['in-progress', 'in_progress'];

/**
 * Park a task for a human review decision at the status the caller evaluated.
 * CAS on that status + a live Task.status, and never over a DIFFERENT halt
 * (an iteration-budget halt keeps its own reason; overriding this hold must
 * not also release that ceiling).
 *
 * NOTE: The hold no longer moves the task to `verify_done` (task 1687): an
 * unsettled review is not a pass, so the HTTP save and the CLI epilogue both
 * hold at `in_progress`. A caller evaluating at `verify_done` (re-hold after
 * an override, old data) stays there — nothing is ever demoted.
 *
 * @param p.taskId - Task to hold / 保留するタスク
 * @param p.fromStatus - Workflow status the caller evaluated (default verify_done) / 呼び出し元が評価した状態
 * @param p.reason - Why a human is needed / 人間が必要な理由
 * @param p.detail - One-line explanation for the human / 説明1行
 * @param p.findings - Findings to show (stored capped by the caller) / 表示する指摘
 * @param p.severity - Highest severity among them / 最大重大度
 * @param p.source - Caller, for the record / 呼び出し元
 * @param p.extra - Extra transition metadata (risk decision etc.) / 追加メタデータ
 * @param p.baseline - Newest resolution when an eligibility inquiry started (ineligible_verifier only; read now when absent) / 照会開始時の解消記録
 * An ineligible-verifier hold is also refused when a person resolved a hold
 * since that baseline or an override took the task over
 * (publish/override/override-hold-guard.ts) — decided here, at the write, so no
 * caller can park over a decision it did not see (task 1845).
 * @returns 'held' when parked now or already parked; 'cas_lost' when the task moved on, was resolved or carries another halt / 結果
 */
export async function holdForHumanReview(p: {
  taskId: number;
  fromStatus?: string;
  reason: ReviewHoldReason;
  detail: string;
  findings: ReviewFinding[];
  severity?: number;
  source: string;
  actor?: TransitionActor;
  sessionId?: number;
  extra?: Record<string, unknown>;
  baseline?: ResolutionBaseline;
}): Promise<'held' | 'cas_lost'> {
  const baseline =
    p.reason === 'ineligible_verifier'
      ? (p.baseline ?? (await readResolutionBaseline(p.taskId)))
      : null;
  const fromStatus = p.fromStatus ?? 'verify_done';
  const where: Prisma.TaskWhereInput = {
    id: p.taskId,
    workflowStatus: fromStatus,
    status: { in: HOLDABLE_STATUSES },
    OR: [{ haltReason: null }, { haltReason: '' }, { haltReason: REVIEW_HOLD_HALT_REASON }],
  };
  const data = {
    haltReason: REVIEW_HOLD_HALT_REASON,
    haltedAt: new Date(),
    resumeCondition: `${p.detail} 解消: 指摘を受け入れて修復へ回す、または上書きして先へ進める。`,
  };
  // The yardstick the held review was judged against: an override is refused
  // once it differs (review-hold-resolve.ts). The gate holds the jury lock
  // here, so no criteria write can land in between.
  const holdRecord = async (client: CriteriaRevisionDb) => {
    const { readCriteriaRevision } = await import('../task/task-criteria-revision');
    const criteriaRevision = await readCriteriaRevision(client, p.taskId);
    return {
      taskId: p.taskId,
      fromStatus,
      toStatus: fromStatus,
      actor: p.actor ?? 'system',
      cause: REVIEW_HOLD_CAUSE,
      phase: 'verify',
      sessionId: p.sessionId,
      metadata: {
        source: p.source,
        holdReason: p.reason,
        detail: p.detail,
        findings: p.findings,
        ...(p.severity != null ? { severity: p.severity } : {}),
        ...(p.extra ?? {}),
        ...(criteriaRevision ? { criteriaRevision } : {}),
      },
    };
  };
  const notHeld = (): 'cas_lost' => {
    log.warn(
      { taskId: p.taskId, source: p.source },
      '[review-hold] Task moved on, was resolved or carries another halt — review hold not written',
    );
    return 'cas_lost';
  };

  // NOTE: The override publication's re-park is not an eligibility inquiry, so
  // it writes like every other reason.
  if (baseline && p.source !== 'review_override_binding') {
    const written = await writeEligibilityHold({
      taskId: p.taskId,
      source: p.source,
      fromStatus,
      baseline,
      write: async (tx, unresolved) => {
        const changed = await tx.task.updateMany({ where: { ...where, ...unresolved }, data });
        if (changed.count > 0) {
          const row = await holdRecord(tx);
          await tx.workflowTransition.create({
            data: { ...row, metadata: JSON.stringify(row.metadata) },
          });
        }
        return changed;
      },
    });
    if (written.count === 0) return notHeld();
  } else {
    const written = await prisma.task.updateMany({ where, data }).catch((err) => {
      log.warn({ err, taskId: p.taskId }, '[review-hold] Hold write failed');
      return { count: 0 };
    });
    if (written.count === 0) return notHeld();
    await recordTransition(await holdRecord(prisma)).catch(() => {});
  }
  await appendHoldEvent('review_hold', p.taskId, {
    holdReason: p.reason,
    detail: p.detail,
    findings: p.findings,
    ...(p.severity != null ? { severity: p.severity } : {}),
    source: p.source,
  });
  log.warn(
    { taskId: p.taskId, reason: p.reason, source: p.source, heldAt: fromStatus },
    '[review-hold] Review could not be settled — task held for a human decision',
  );
  return 'held';
}

/** The parts of a 'hold' review result the hold records. */
export interface HeldReview {
  severity: number;
  reasons: string[];
  findings?: ReviewFinding[];
  awaitingHuman?: { reason: ReviewHoldReason; detail: string };
  seats?: unknown;
  dispute?: unknown;
  unavailableRisk?: unknown;
}

/**
 * Write the hold for a review whose verdict is 'hold' — the one call both jury
 * gates (HTTP save, CLI epilogue) make, so they record it identically.
 *
 * @param p.taskId - Task to hold / 保留するタスク
 * @param p.review - The held review result / 保留になったレビュー結果
 * @param p.source - Which gate / どのゲートか
 * @param p.fromStatus - Workflow status the gate evaluated / 評価時の状態
 * @returns Same as holdForHumanReview / 結果
 */
export async function holdFromReview(p: {
  taskId: number;
  review: HeldReview;
  source: 'http_save' | 'cli_epilogue';
  fromStatus?: string;
  actor?: TransitionActor;
  sessionId?: number;
}): Promise<'held' | 'cas_lost'> {
  const { review } = p;
  return holdForHumanReview({
    taskId: p.taskId,
    fromStatus: p.fromStatus,
    reason: review.awaitingHuman?.reason ?? 'jury_unavailable_high_risk',
    detail: review.awaitingHuman?.detail ?? review.reasons[0] ?? '',
    findings: capFindingsForStorage(review.findings),
    severity: review.severity,
    source: p.source,
    actor: p.actor,
    sessionId: p.sessionId,
    extra: {
      ...(review.seats ? { seats: review.seats } : {}),
      ...(review.dispute ? { dispute: review.dispute } : {}),
      ...(review.unavailableRisk ? { risk: review.unavailableRisk } : {}),
    },
  });
}
