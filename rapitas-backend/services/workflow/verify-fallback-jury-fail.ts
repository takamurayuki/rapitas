/**
 * verify-fallback-jury-fail
 *
 * Applies a FAIL verdict of the CLI epilogue's fallback jury gate: bounce to
 * the implementer, or block when repairs are exhausted, then record the
 * stopped completion. Not responsible for running the review or for the
 * pass path (verify-fallback-jury-gate.ts).
 *
 * NOTE: Split out of verify-fallback-jury-gate.ts unchanged (file-size limit,
 * task 1589). Module paths match the original so every test's mock.module
 * still targets the same modules.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { recordTransition, type TransitionActor } from './transition-recorder';
import { blockTaskOrRecordReason, resolveHoldCause } from './blocked-write-support';
import type { WorkflowAdvanceResult } from './workflow-types';
import type { JuryRunSeen } from './jury-review-run';
import { capFindingsForStorage } from '../agents/verification/review-findings';
import type { DiffReviewResult } from '../agents/verification/adversarial-diff-review-verdict';
import type { FallbackJuryOutcome } from './verify-fallback-jury-gate';

// NOTE: Same logger name as the gate — keeps the observed log `name` identical.
const log = createLogger('workflow-cli-executor');

/**
 * Bounce or block on a failing fallback review, as the gate did inline.
 *
 * @param p.taskId - Task / タスクID
 * @param p.currentWfStatus - Status evaluated / 評価時の状態
 * @param p.verifyContent - verify.md body / verify.md 本文
 * @param p.actor - Role for transitions / 遷移の担い手
 * @param p.sessionId - Session for transitions / セッションID
 * @param p.review - The failing review / 不合格の審査結果
 * @param p.complete - Writes the gate's completion record / 完了記録を書く関数
 * @param p.seen - Builds the run's seen identifiers / 実行の識別子を作る関数
 * @returns The gate outcome and what the run saw / ゲートの結果と実行が見たもの
 */
export async function applyFallbackFail(p: {
  taskId: number;
  currentWfStatus: string;
  verifyContent: string;
  actor: TransitionActor;
  sessionId: number;
  review: DiffReviewResult;
  complete: (outcome: 'passed' | 'stopped', status?: string) => Promise<void>;
  seen: (outcome: 'passed' | 'stopped' | null) => JuryRunSeen;
}): Promise<{ result: FallbackJuryOutcome; seen: JuryRunSeen }> {
  const { taskId, currentWfStatus, verifyContent, actor, sessionId, review, complete, seen } = p;
  // Same reason builder as the HTTP path (verify-adversarial-review.ts, task 1547).
  const { buildJuryRepairReasonForTask } = await import('./jury-repair-history');
  const reason = await buildJuryRepairReasonForTask(taskId, review);
  const { attemptVerifyRepairOrWithdraw } = await import('./no-change-shortcut/repair-or-withdraw');
  const { juryBounceGrounds } = await import('./repair-cause');
  // Grounds ride on the bounce row (see verify-adversarial-review.ts).
  const repair = await attemptVerifyRepairOrWithdraw(
    taskId,
    currentWfStatus,
    reason,
    verifyContent,
    juryBounceGrounds(reason, capFindingsForStorage(review.findings)),
  );
  if (repair.stale) {
    // The workflow moved past the evaluated status meanwhile — neither
    // bounce nor block (same CAS rule as the hard-fail branch), and no
    // completion record: this verdict was not acted on.
    return {
      result: { stop: true, phaseStatus: currentWfStatus as WorkflowAdvanceResult['status'] },
      seen: seen(null),
    };
  }

  const { markLatestExecutionFailed } = await import('./publish/mark-latest-execution-failed');
  await markLatestExecutionFailed(taskId, reason);
  let phaseStatus = currentWfStatus as WorkflowAdvanceResult['status'];
  const row = {
    actor,
    phase: 'verify',
    sessionId,
    metadata: {
      severity: review.severity,
      reasons: review.reasons.slice(0, 5),
      findings: capFindingsForStorage(review.findings),
    },
    invariantViolation: true,
    invariantMessage: reason,
  };
  if (repair.bounced && repair.newStatus) {
    phaseStatus = repair.newStatus as WorkflowAdvanceResult['status'];
    log.warn(
      { taskId, attempt: repair.attempt, severity: review.severity },
      '[WorkflowCLIExecutor] Adversarial review FAILED on the epilogue path — bounced to implementer',
    );
    if (!repair.cutoffRecorded) {
      await recordTransition({
        taskId,
        fromStatus: currentWfStatus,
        toStatus: phaseStatus,
        cause: 'adversarial_review_failed',
        ...row,
        metadata: { ...row.metadata, source: 'cli_epilogue' },
      }).catch(() => {});
    }
  } else {
    // NOTE: `source` stays 'cli_epilogue' — the same value readers see on bounce rows.
    await blockTaskOrRecordReason(
      prisma,
      {
        taskId,
        ...(await resolveHoldCause(taskId, repair.cutoffRecorded, 'adversarial_review_failed')),
        ...row,
        reason: reason || '差分レビューが不合格のため停止しました',
        source: 'cli_epilogue',
        rowStatus: { fromStatus: currentWfStatus, toStatus: phaseStatus },
      },
      log,
    );
    log.warn(
      { taskId, severity: review.severity },
      '[WorkflowCLIExecutor] Adversarial review FAILED on the epilogue path and repairs exhausted — blocked',
    );
  }
  await complete('stopped', phaseStatus);
  return { result: { stop: true, phaseStatus }, seen: seen('stopped') };
}
