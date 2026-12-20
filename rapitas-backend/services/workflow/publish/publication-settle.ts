/**
 * publication-settle
 *
 * Turns the result of a LATER publication (a review-hold override, or the resume after a GitHub
 * outage) into the task's next state: bounce for a gate failure, wait, block, hold for the merge,
 * or complete. Moved out of review-hold-publish.ts (task 1732) so both share one classification.
 * Not responsible for publishing, nor for the binding check made before publishing.
 *
 * NOTE: Completion here is a CAS on verify_done, not the requirement-replan receipt path (see
 * review-hold-publish.ts).
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { recordTransition } from '../transition-recorder';
import { recordCompletionOutcome } from '../completion-outcome';
import { holdForHumanReview, type ReviewHoldDetails } from '../review-hold';
import { verifierConfirmedForCompletion } from '../verifier-completion-check';
import { blockTaskOrRecordReason } from '../blocked-write-support';
import { taskHasLinkedPr } from '../workflow-cli-executor-helpers';
import { holdForRequiredMerge } from '../required-merge-hold';
import {
  isAwaitingRequiredMerge,
  isAwaitingStagedPrCompletion,
} from '../verify-settle-artifact-recovery';
import { holdPublishWait, publicationStateAfter } from '../github-outage/publish-wait';
import { publicationFailureMetadata } from './publication-failure-metadata';
import {
  shortcutConfirmsNoChange,
  withdrawIfWorktreeChanged,
} from '../no-change-shortcut/completion';
import { beginNoChangeClosure, closeConcernsForNoChangeTask } from '../../memory/concern-no-change';
import type { PublishBinding } from './workflow-auto-commit-binding';
import type { AutoCommitPRResult } from './workflow-auto-commit-types';
import type { OverridePublisher } from './override-publisher';

const log = createLogger('workflow:review-hold-publish');

/** How a publication after an override (or an outage wait) ended. */
export type OverridePublication =
  | 'completed'
  | 'held_for_merge'
  | 'gate_blocked'
  | 'pr_not_created'
  | 'unverifiable'
  | 'binding_mismatch'
  | 'publication_failed'
  | 'verifier_unconfirmed'
  | 'already_moved';

/**
 * Put the task back on the hold it was overridden from, recording why.
 *
 * @param taskId - Task id / タスクID
 * @param ctx - Override binding and the hold / 上書きの対象と保留
 * @param mismatch - What no longer matches / 不一致の理由
 * @returns Always `binding_mismatch` / 常に binding_mismatch
 */
export async function reHoldOverride(
  taskId: number,
  ctx: { binding: PublishBinding; hold: ReviewHoldDetails },
  mismatch: string,
): Promise<'binding_mismatch'> {
  await holdForHumanReview({
    taskId,
    reason: ctx.hold.reason,
    detail: `${mismatch}。上書きの対象と一致しないため公開していません。`,
    findings: ctx.hold.findings,
    severity: ctx.hold.severity,
    source: 'review_override_binding',
    extra: { overrideBinding: ctx.binding, bindingMismatch: mismatch },
  });
  log.warn({ taskId, mismatch }, '[review-hold] Override no longer matches — re-held');
  return 'binding_mismatch';
}

/**
 * Settle a task at verify_done from its publication result. Never throws for publication errors.
 *
 * @param p.acpr - performAutoCommitAndPR result / 公開処理の結果
 * @param p.publisher - Classifier and gate-failure handler / 分類と差し戻し処理
 * @param p.source - Caller, for the merge/outage hold / 呼び出し元
 * @param p.metadata - Marks the written transitions / 遷移に付ける印
 * @param p.onBindingMismatch - Re-park for a human (override only) / 上書き不一致の処理
 * @returns How it ended / 結果
 */
export async function settlePublication(p: {
  taskId: number;
  verifyContent: string;
  acpr: AutoCommitPRResult;
  publisher: Pick<OverridePublisher, 'isNoChangeCompletion' | 'handleVerifyGateBlocked'>;
  source: string;
  metadata: Record<string, unknown>;
  onBindingMismatch?: (mismatch: string) => Promise<'binding_mismatch'>;
}): Promise<OverridePublication> {
  const { taskId, verifyContent, acpr, metadata } = p;
  const { isNoChangeCompletion, handleVerifyGateBlocked } = p.publisher;

  if (acpr.bindingMismatch && p.onBindingMismatch) return p.onBindingMismatch(acpr.bindingMismatch);

  if (acpr.verificationBlocked) {
    // Unverifiable: the gate already persisted the blocked task and evidence.
    if (acpr.verificationUnverifiable) return 'unverifiable';
    await handleVerifyGateBlocked({
      taskId,
      gateReason: acpr.error ?? '自動検証に失敗しました（lint/型/テスト/スコープ）。',
      gateRecoveryBlocked: null,
      savedContent: verifyContent,
    });
    return 'gate_blocked';
  }

  // Task 2023: the diff can change while publishing; a changed worktree never completes.
  if (await withdrawIfWorktreeChanged(taskId)) return 'already_moved';

  // Task 1732: a push/PR failure during a GitHub outage waits instead of failing.
  const publication = await publicationStateAfter(prisma, taskId, acpr);
  if (publication === 'waiting') {
    return (await holdPublishWait({ taskId, source: p.source }))
      ? 'held_for_merge'
      : 'already_moved';
  }

  const prRequested = acpr.requested ? acpr.requested.autoCreatePR : true;
  const commitRequested = acpr.requested ? acpr.requested.autoCommit : true;
  const prSatisfied =
    publication === 'normal' &&
    (!prRequested || acpr.autoPRResult?.success === true || (await taskHasLinkedPr(taskId)));
  const commitSatisfied = !commitRequested || acpr.autoCommitResult?.success === true;
  // "Nothing to publish" must be CONFIRMED by a step's own report (git's "No
  // commits between" / "nothing to commit"). NOTE: filesChanged 0 alone is not
  // a confirmation — it also comes from an already-committed tree, where a
  // failed PR step (auth, network) still means work was never published. It
  // is passed only to veto (a commit that changed files is never "no change").
  const filesChanged = acpr.autoCommitResult?.filesChanged;
  const classified =
    publication === 'normal' &&
    ((prRequested && !prSatisfied) || !commitSatisfied) &&
    isNoChangeCompletion({
      errorBlob: `${acpr.autoPRResult?.error ?? ''} ${acpr.autoCommitResult?.error ?? ''} ${acpr.error ?? ''}`,
      filesChanged: typeof filesChanged === 'number' && filesChanged > 0 ? filesChanged : undefined,
    });
  // Task 2023: inside the shortcut a confirmation holds whatever the PR setting.
  const noChange =
    classified || (await shortcutConfirmsNoChange(taskId, publication, filesChanged));

  const hold = (cause: string, reason: string, invariantMessage: string) =>
    blockTaskOrRecordReason(
      prisma,
      {
        taskId,
        cause,
        reason,
        actor: 'system',
        phase: 'verify',
        source: metadata.reviewOverride === true ? 'review-hold-publish' : p.source,
        rowStatus: { fromStatus: 'verify_done', toStatus: 'verify_done' },
        // Stop rows only; completion rows keep the caller's metadata as is.
        metadata: { ...metadata, ...publicationFailureMetadata(acpr) },
        invariantViolation: true,
        invariantMessage,
      },
      log,
    );
  const blockPublication = async (failure: string): Promise<'publication_failed'> => {
    await hold(
      'verify_publication_failed',
      failure || 'commit/PR が失敗しました',
      'commit/PR が成功しなかったため、完了にしません。',
    );
    log.warn(
      { taskId, failure, pushOutput: acpr.autoPRResult?.pushOutput },
      '[review-hold] Publication after override failed — not completed',
    );
    return 'publication_failed';
  };

  // A stop or an overall error is not a publication, even when an earlier PR
  // is already linked or nothing seems to have changed. Checked BEFORE the
  // missing-PR branch: a stopped task must not be handed to the PR-only retry.
  const overall = acpr.requested ? acpr.error : (acpr.error ?? 'commit/PR の結果を取得できません');
  if (overall) return blockPublication(overall);

  if (prRequested && !prSatisfied && !noChange) {
    await hold(
      'verify_pr_not_created',
      acpr.autoPRResult?.error || acpr.error || 'PRが作成されませんでした',
      '検証通過後にPRが作成されませんでした。PR作成成功まで完了にしません。',
    );
    log.warn(
      { taskId, pushOutput: acpr.autoPRResult?.pushOutput },
      '[review-hold] No PR was created — not completed',
    );
    return 'pr_not_created';
  }

  // Each step's own failure blocks too: a requested commit that failed, a PR
  // step that failed (e.g. the push to an already-linked PR), or a merge that
  // was attempted and failed (a watcher hand-off is `deferred`, not a failure).
  const stepFailure =
    (commitSatisfied || noChange
      ? null
      : (acpr.autoCommitResult?.error ?? 'コミットに失敗しました')) ??
    (acpr.autoPRResult?.success === false && !noChange
      ? (acpr.autoPRResult.error ?? 'PR の作成または更新に失敗しました')
      : null) ??
    (acpr.autoMergeResult?.success === false && !acpr.autoMergeResult.deferred
      ? (acpr.autoMergeResult.error ?? 'マージに失敗しました')
      : null);
  if (stepFailure) return blockPublication(stepFailure);

  if (!noChange) {
    // Fail closed on an unreadable policy, as every other completion path does.
    const awaitMerge = await isAwaitingRequiredMerge(taskId).catch(() => true);
    const awaitStaged =
      awaitMerge || (await isAwaitingStagedPrCompletion(taskId).catch(() => true));
    if (awaitMerge || awaitStaged) {
      const held = await holdForRequiredMerge({
        taskId,
        fromStatus: 'verify_done',
        source: p.source,
        metadata,
      });
      return held ? 'held_for_merge' : 'already_moved';
    }
  }

  const cause = noChange ? 'verify_no_change_confirmed' : 'verify_passed';
  if (!(await verifierConfirmedForCompletion(taskId, 'override_publish'))) {
    return 'verifier_unconfirmed';
  }
  // Announced before the write so a promotion cycle waits for the concern closure.
  const release = noChange ? beginNoChangeClosure() : undefined;
  try {
    const completed = await prisma.task
      .updateMany({
        where: { id: taskId, workflowStatus: 'verify_done' },
        data: { status: 'done', workflowStatus: 'completed', completedAt: new Date() },
      })
      .catch(() => ({ count: 0 }));
    if (completed.count === 0) return 'already_moved';
    void recordCompletionOutcome(taskId);
    await recordTransition({
      taskId,
      fromStatus: 'verify_done',
      toStatus: 'completed',
      actor: 'system',
      cause,
      phase: 'verify',
      metadata,
    }).catch(() => {});
    if (noChange) await closeConcernsForNoChangeTask(prisma, taskId);
  } finally {
    release?.();
  }
  log.info({ taskId, cause }, '[review-hold] Overridden review published and completed');
  return 'completed';
}
