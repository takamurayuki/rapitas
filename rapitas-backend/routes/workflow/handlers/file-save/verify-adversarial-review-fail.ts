/**
 * FileSave Verify Adversarial Review — FAIL branch
 *
 * Applies a FAIL verdict of the adversarial diff review on the HTTP verify.md
 * save: history-contamination recovery (worktree rebuild + one re-review),
 * the implementer bounce, or a block when repairs / recovery are exhausted.
 * Not responsible for running the first review or for the completion record
 * (verify-adversarial-review.ts).
 *
 * NOTE: Split out of verify-adversarial-review.ts (file-size limit, task 1589).
 * Module paths match the original so every test's mock.module still targets
 * the same modules. Task 1687: every compare-and-swap and record uses the
 * in_progress review status — the task no longer reaches verify_done before
 * this verdict, and comparing against verify_done would discard every FAIL.
 */
import { writeBlockedTask } from '../../../../services/workflow/blocked-task-write';
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { recordTransition } from '../../../../services/workflow/transition-recorder';
import { markLatestExecutionFailed, wasNonConvergenceCutoffJustRecorded } from './shared';
import { capFindingsForStorage } from '../../../../services/agents/verification/review-findings';
import type { DiffReviewResult } from '../../../../services/agents/verification/adversarial-diff-review-verdict';
import { VERIFY_REVIEW_STATUS } from '../../../../services/workflow/verify-review-pending';
import type {
  AdversarialReviewOutcome,
  DecidingReview,
  ReviewParams,
} from './verify-adversarial-review';

// NOTE: Same logger name as before the split — keeps the observed log `name` identical.
const log = createLogger('routes:workflow:handlers:files');

/**
 * Apply a FAIL verdict: recover, bounce or block, exactly as the review
 * stage did inline before the split.
 *
 * @param p.params - The review stage's inputs / 審査段階の入力
 * @param p.review - The failing review / 不合格の審査結果
 * @param p.reviewSession - Session whose worktree was reviewed / 審査した worktree のセッション
 * @param p.canApply - Pre-apply check of the jury run (false = discard) / 適用前の確認
 * @param p.state - Status and flags so far / ここまでの状態とフラグ
 * @returns The outcome and the review that decided it (the re-review after a rebuild) / 結果と判定を決めた審査
 */
export async function applyFailVerdict(p: {
  params: ReviewParams;
  review: DiffReviewResult;
  reviewSession: { worktreePath: string | null } | null;
  canApply: (review: DecidingReview) => Promise<boolean>;
  state: { newStatus: string | undefined; verifyGateBlocked: boolean; staleVerifyRequest: boolean };
}): Promise<{ outcome: AdversarialReviewOutcome; deciding: DecidingReview }> {
  const { review, reviewSession, canApply } = p;
  const { taskId, executionId, savedContent, preferredBaseBranchForVerify } = p.params;
  let { newStatus, verifyGateBlocked, staleVerifyRequest } = p.state;
  let deciding: DecidingReview = review;
  const discarded = (): { outcome: AdversarialReviewOutcome; deciding: DecidingReview } => ({
    outcome: { newStatus, verifyGateBlocked, staleVerifyRequest: true },
    deciding: null,
  });
  const { reviewDiffAdversarially } =
    await import('../../../../services/agents/verification/adversarial-diff-review');
  // History-contamination recovery (task 539): when the out-of-plan files
  // behind this FAIL came from BRANCH HISTORY (the worktree was cut on
  // another task's unmerged branch), an implementer bounce can never fix
  // it — editing the working tree cannot remove ancestor commits. Rebuild
  // the worktree from the base branch instead, then re-review ONCE.
  const { tryRecoverFromHistoryContamination, notifyRecoveryFallbackBlocked } =
    await import('../../../../services/workflow/worktree-rebuild-recovery');
  const recovery = await tryRecoverFromHistoryContamination(
    taskId,
    reviewSession?.worktreePath,
    preferredBaseBranchForVerify,
  ).catch(
    () => ({ recovered: false }) as Awaited<ReturnType<typeof tryRecoverFromHistoryContamination>>,
  );

  let activeReview = review;
  let reviewStillFailing = true;
  if (recovery.recovered) {
    const retryReview = await reviewDiffAdversarially({
      taskId,
      worktreePath: recovery.newWorktreePath,
    }).catch(() => null);
    // The re-review on the rebuilt worktree is what decides now.
    deciding = retryReview;
    if (!(await canApply(retryReview))) return discarded();
    if (!retryReview || retryReview.verdict !== 'fail') {
      reviewStillFailing = false;
      // Same compare-and-swap guard as below: the rebuild + re-review took
      // real time — only resume the normal completion flow when the task
      // is still at the status this evaluation was based on.
      const liveAfterRecovery = await prisma.task
        .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
        .catch(() => null);
      if (liveAfterRecovery?.workflowStatus !== VERIFY_REVIEW_STATUS) {
        staleVerifyRequest = true;
        if (liveAfterRecovery?.workflowStatus) newStatus = liveAfterRecovery.workflowStatus;
        log.warn(
          {
            taskId,
            actualStatus: liveAfterRecovery?.workflowStatus,
            reasons: activeReview.reasons.slice(0, 5),
          },
          '[Workflow] Worktree rebuild recovery finished after the workflow moved on — skipping',
        );
      } else {
        log.info(
          { taskId, newWorktreePath: recovery.newWorktreePath },
          '[Workflow] Adversarial review passed after worktree rebuild recovery — resuming normal flow',
        );
      }
    } else {
      // Report the RETRY's reasons — the pre-rebuild verdict is stale.
      activeReview = retryReview;
    }
  }

  // Headline + same-kind examples and, on a third same-kind bounce, a method review (task 1547).
  const { buildJuryRepairReasonForTask } =
    await import('../../../../services/workflow/jury-repair-history');
  const reason = await buildJuryRepairReasonForTask(taskId, activeReview);

  if (
    reviewStillFailing &&
    (recovery.reason === 'recovery_already_used' || recovery.reason === 'patch_apply_conflict')
  ) {
    // Contamination recovery exhausted (受入基準3) or failed after the old
    // worktree was destroyed (受入基準2c): an implementer bounce is either
    // futile (same contaminated history again) or impossible (no worktree)
    // — block + notify directly, WITHOUT attemptVerifyRepair.
    const liveTask = await prisma.task
      .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
      .catch(() => null);
    if (liveTask?.workflowStatus !== VERIFY_REVIEW_STATUS) {
      staleVerifyRequest = true;
      if (liveTask?.workflowStatus) newStatus = liveTask.workflowStatus;
      log.warn(
        {
          taskId,
          recoveryReason: recovery.reason,
          actualStatus: liveTask?.workflowStatus,
          reasons: activeReview.reasons.slice(0, 5),
        },
        '[Workflow] Recovery-blocked verdict arrived after the workflow moved on — skipping',
      );
    } else {
      verifyGateBlocked = true;
      const blockedTitle =
        recovery.reason === 'recovery_already_used'
          ? '差分レビューが再び計画外混入で不合格（worktree再構築の上限到達）'
          : 'worktree再構築リカバリが失敗しました';
      const blockedMessage =
        recovery.reason === 'recovery_already_used'
          ? `タスク #${taskId} はブランチ履歴汚染による worktree 再構築を既に1回実施済みですが、再度計画外混入が検出されました。手動確認が必要です。`
          : `タスク #${taskId} の worktree 再構築中にパッチ適用が失敗しました。退避タグ（recovery/task-${taskId}-*）から手動復旧してください。`;
      // Dynamic import mirrors this handler's convention — keeps the
      // static graph free of config/database for test isolation.
      const { writeBlockedStatusDurable } =
        await import('../../../../services/workflow/durable-blocked-write');
      await writeBlockedStatusDurable({
        taskId,
        log,
        source: 'Workflow',
        notification: { title: blockedTitle, message: blockedMessage },
      });
      await notifyRecoveryFallbackBlocked(taskId, blockedTitle, blockedMessage);
      await markLatestExecutionFailed(taskId, reason);
      await recordTransition({
        taskId,
        fromStatus: VERIFY_REVIEW_STATUS,
        toStatus: VERIFY_REVIEW_STATUS,
        actor: 'system',
        cause: 'adversarial_review_failed',
        phase: 'verify',
        metadata: {
          severity: activeReview.severity,
          reasons: activeReview.reasons.slice(0, 5),
          findings: capFindingsForStorage(activeReview.findings),
          recoveryOutcome: recovery.reason,
          recoveryExhausted: recovery.reason === 'recovery_already_used',
        },
        invariantViolation: true,
        invariantMessage: reason,
      }).catch(() => {});
      log.warn(
        { taskId, recoveryReason: recovery.reason, severity: activeReview.severity },
        '[Workflow] History-contamination recovery unavailable — task blocked (no implementer bounce)',
      );
    }
  } else if (reviewStillFailing) {
    const { attemptVerifyRepair } =
      await import('../../../../services/workflow/verify-self-repair');
    const { juryBounceGrounds } = await import('../../../../services/workflow/repair-cause');
    // 差し戻しでは、状態変更と根拠付きの verify_repair 遷移が同時に確定する。
    // NOTE: 審査中は in_progress のまま（task 1687）。verify_done を経ずに差し戻す。
    const repair = await attemptVerifyRepair(
      taskId,
      VERIFY_REVIEW_STATUS,
      reason,
      savedContent,
      juryBounceGrounds(reason, capFindingsForStorage(activeReview.findings)),
    ).catch(() => ({ bounced: false }) as Awaited<ReturnType<typeof attemptVerifyRepair>>);
    if (!repair.stale && repair.bounced && repair.newStatus) {
      // 再キュー後に新しい実行が始まっても、承認情報が指す実行だけを更新する。
      if (executionId != null) {
        try {
          await prisma.agentExecution.updateMany({
            where: { id: executionId, status: { in: ['running', 'completed'] } },
            data: { status: 'failed', errorMessage: reason, completedAt: new Date() },
          });
        } catch {
          log.warn(
            { taskId, executionId },
            '[Workflow] 差し戻し対象の実行状態を更新できませんでした',
          );
        }
      }
      return {
        outcome: { newStatus: repair.newStatus, verifyGateBlocked: true, staleVerifyRequest },
        deciding,
      };
    }
    // 修復側の競合判定は、別の実行が同じ状態名に戻った場合も検出する。
    const liveTask = await prisma.task
      .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
      .catch(() => null);
    if (repair.stale || liveTask?.workflowStatus !== VERIFY_REVIEW_STATUS) {
      staleVerifyRequest = true;
      // Report what the task ACTUALLY is now (e.g. 'completed'), not the
      // in_progress review status this stale evaluation was based on — the response
      // reaches the saving agent, and it must not be told a status that
      // isn't true in the DB.
      if (liveTask?.workflowStatus) newStatus = liveTask.workflowStatus;
      log.warn(
        {
          taskId,
          severity: activeReview.severity,
          actualStatus: liveTask?.workflowStatus,
          reasons: activeReview.reasons.slice(0, 5),
        },
        '[Workflow] Adversarial review FAIL arrived after the workflow moved on — skipping rollback entirely',
      );
    } else {
      verifyGateBlocked = true;
      await writeBlockedTask(prisma, taskId).catch(() => {});
      await markLatestExecutionFailed(taskId, reason);
      log.warn(
        { taskId, severity: activeReview.severity },
        '[Workflow] Adversarial diff review FAILED and repairs exhausted — task stays blocked',
      );
      // The non-convergence cutoff already recorded its OWN
      // `verify_repair_non_convergence` transition for this rejection
      // (verify-self-repair.ts) — recording `adversarial_review_failed`
      // here too would duplicate it (task 674: two rows 43ms apart; task
      // 715 recurred even with the wasNonConvergenceCutoffJustRecorded
      // DB-read guard below, so `repair.cutoffRecorded` — the in-band
      // signal from THIS exact attemptVerifyRepair() call, task 710 — is
      // checked first as the authoritative source).
      if (!repair.cutoffRecorded && !(await wasNonConvergenceCutoffJustRecorded(taskId))) {
        await recordTransition({
          taskId,
          toStatus: VERIFY_REVIEW_STATUS,
          fromStatus: VERIFY_REVIEW_STATUS,
          actor: 'system',
          cause: 'adversarial_review_failed',
          phase: 'verify',
          metadata: {
            severity: activeReview.severity,
            reasons: activeReview.reasons.slice(0, 5),
            // Structured findings (severity / evidence / repro) for the
            // desktop review history; reasons stay for older readers.
            findings: capFindingsForStorage(activeReview.findings),
          },
          invariantViolation: true,
          invariantMessage: reason,
        }).catch(() => {});
      }
    }
  }

  return { outcome: { newStatus, verifyGateBlocked, staleVerifyRequest }, deciding };
}
