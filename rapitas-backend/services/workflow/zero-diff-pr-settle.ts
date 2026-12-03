/**
 * zero-diff-pr-settle
 *
 * Acts on a confirmed zero-diff verdict: writes the evidence row first, then
 * either holds for the required merge (system resolver) or completes. Also the
 * CLI epilogue's zero-diff branch. Not responsible for judging the target PR
 * (zero-diff-pr-completion.ts).
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { CompletionReviewReceipt } from './requirement-replan-commit';
import type { TransitionActor } from './transition-recorder';
import type { WorkflowAdvanceResult } from './workflow-types';
import { classifyZeroDiffTarget, type ZeroDiffVerdict } from './zero-diff-pr-completion';

const log = createLogger('workflow:zero-diff-pr-settle');

export const ZERO_DIFF_PR_VERIFIED_CAUSE = 'zero_diff_pr_verified';

type Confirmed = Extract<ZeroDiffVerdict, { kind: 'confirmed' }>;

/**
 * Record the evidence, then hold for the merge or complete.
 *
 * @param p.verdict - Confirmed verdict / 確認済みの判定
 * @param p.receipt - Server-held review receipt / 受領書
 * @param p.source - Caller name / 呼び出し元
 * @param p.sessionId - Session, if any / セッションID
 * @param p.fromStatus - Caller's current workflowStatus; the hold's CAS matches it
 *   (HTTP: verify_done, CLI: in_progress) / 呼び出し元の現在の workflowStatus
 * @param p.actor - Actor recorded on the hold / 保留の記録者
 * @returns `held` for a required merge, `lost` when the hold's CAS found the task
 *   elsewhere, else `completed` (`already` when another path won) / 結果
 * @throws When the evidence cannot be written or the completion is held / 記録失敗・完了保留
 */
export async function settleZeroDiffConflict(p: {
  verdict: Confirmed;
  receipt: CompletionReviewReceipt | undefined;
  source: string;
  sessionId?: number;
  fromStatus?: string;
  actor?: TransitionActor;
}): Promise<{ outcome: 'held' | 'lost' | 'completed'; already: boolean }> {
  const { verdict, receipt } = p;
  if (!receipt) throw new Error('Missing server completion review receipt');
  const taskId = receipt.taskId;
  const fromStatus = p.fromStatus ?? 'verify_done';
  // NOTE: `prisma.create`, not recordTransition: that one swallows write errors,
  // and a completion without its evidence row must not happen.
  await prisma.workflowTransition.create({
    data: {
      taskId,
      fromStatus,
      toStatus: fromStatus,
      actor: 'system',
      cause: ZERO_DIFF_PR_VERIFIED_CAUSE,
      phase: 'verify',
      metadata: JSON.stringify({ source: p.source, ...verdict.evidence }),
    },
  });

  if (verdict.form === 'system') {
    const { isAwaitingRequiredMerge } = await import('./verify-settle-artifact-recovery');
    if (await isAwaitingRequiredMerge(taskId).catch(() => true)) {
      const { holdForRequiredMerge } = await import('./required-merge-hold');
      // NOTE: the CAS matches the CALLER's status — the CLI epilogue is still at
      // in_progress here; a fixed verify_done left it unheld (task 1665 verify).
      const held = await holdForRequiredMerge({
        taskId,
        fromStatus,
        actor: p.actor,
        sessionId: p.sessionId,
        source: p.source,
        metadata: { prNumber: verdict.evidence.prNumber },
      });
      if (!held) {
        log.warn({ taskId, fromStatus, source: p.source }, '[zero-diff] required-merge hold lost');
        return { outcome: 'lost', already: false };
      }
      return { outcome: 'held', already: false };
    }
  }

  const { completeReviewedTask } = await import('./requirement-replan-commit');
  const done = await completeReviewedTask(prisma, receipt, {
    cause: 'conflict_resolution_completed',
    sessionId: p.sessionId,
  });
  if (!done.committed && done.reason !== 'already_completed') {
    throw new Error(`Reviewed conflict completion held: ${done.reason}`);
  }
  log.info(
    { taskId, prNumber: verdict.evidence.prNumber, source: p.source },
    '[zero-diff] conflict task completed on the confirmed target PR',
  );
  return { outcome: 'completed', already: !done.committed };
}

/**
 * The CLI epilogue's branch for an empty-diff conflict task. It replaces the
 * empty-diff gate, the jury and commit/PR; the verifier-eligibility check stays.
 *
 * @param p - Epilogue inputs / エピローグの入力
 * @returns The phase status to report, or null for the ordinary path / 通常経路なら null
 */
export async function resolveZeroDiffEpilogue(p: {
  taskId: number;
  currentWfStatus: string;
  actor: TransitionActor;
  sessionId: number;
  receipt: CompletionReviewReceipt | undefined;
}): Promise<WorkflowAdvanceResult['status'] | null> {
  const verdict = await classifyZeroDiffTarget(p.taskId);
  if (verdict.kind === 'not_applicable') return null;
  const stay = p.currentWfStatus as WorkflowAdvanceResult['status'];
  if (verdict.kind === 'unconfirmed') {
    const { blockVerifyWithoutChanges } = await import('./workflow-cli-executor-no-change-block');
    return blockVerifyWithoutChanges({
      taskId: p.taskId,
      currentWfStatus: p.currentWfStatus,
      actor: p.actor,
      sessionId: p.sessionId,
      reason: `zero_diff_pr_unconfirmed:${verdict.reason}`,
    });
  }
  const { holdIfVerifierIneligible } = await import('./verifier-eligibility');
  const input = {
    taskId: p.taskId,
    fromStatus: p.currentWfStatus,
    source: 'cli_epilogue' as const,
    sessionId: p.sessionId,
    phase: 'after_run' as const,
  };
  const first = await holdIfVerifierIneligible({ ...input, reliefMode: 'pending' });
  if (first.outcome !== 'ok' && first.outcome !== 'relief_pending') return stay;
  const second = await holdIfVerifierIneligible({ ...input, reliefMode: 'evaluate' });
  if (second.outcome !== 'ok') return stay;
  const settled = await settleZeroDiffConflict({
    verdict,
    receipt: p.receipt,
    source: 'WorkflowCLIExecutor (zero diff)',
    sessionId: p.sessionId,
    fromStatus: p.currentWfStatus,
    actor: p.actor,
  });
  return settled.outcome === 'completed' ? 'completed' : stay;
}
