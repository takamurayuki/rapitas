/**
 * Verify stage ends
 *
 * Turns each stage's return value into the recorded result. Pure: no I/O, and
 * structural parameter types so services never import the route layer.
 */
import { PR_CREATION_IN_FLIGHT_ERROR } from '../pr-in-flight-wait';
import { PUBLICATION_CANCELLED_ERROR } from '../publication-cancellation-guard';
import type { AutoCommitPRResult } from '../publish/workflow-auto-commit-types';
import type { StageEnd } from './stage-types';

/**
 * @param check - Pre-save check outcome / 保存前の検査の結果
 * @returns Recorded end / 段の終了
 */
export function preSaveEnd(check: { ok: boolean; summary: string }): StageEnd {
  return check.ok ? { result: 'passed' } : { result: 'failed', reason: check.summary };
}

/**
 * @param stopped - Result the local save stage returned early, or null / 早期終了の結果
 * @returns Recorded end / 段の終了
 */
export function localSaveEnd(stopped: AutoCommitPRResult | null): StageEnd {
  if (!stopped) return { result: 'passed' };
  const deliberate = stopped.error === PUBLICATION_CANCELLED_ERROR || !!stopped.bindingMismatch;
  return { result: deliberate ? 'stopped' : 'failed', reason: stopped.error };
}

/**
 * @param drift - Harness sync outcome; null when there was no drift / 追従の結果
 * @returns Recorded end / 段の終了
 */
export function harnessSyncEnd(
  drift: { sync: { status: string; detail: string } } | null,
): StageEnd {
  const status = drift?.sync.status;
  if (!drift || status === 'not_attempted' || status === 'skipped') {
    return { result: 'skipped', reason: drift?.sync.detail };
  }
  const failed = status === 'conflict_unresolved' || status === 'reverify_failed';
  return failed ? { result: 'failed', reason: drift.sync.detail } : { result: 'passed' };
}

/**
 * @param guard - Publish guard outcome / 公開前ガードの結果
 * @returns Recorded end / 段の終了
 */
export function publishGuardEnd(guard: { ok: boolean; error?: string }): StageEnd {
  return guard.ok ? { result: 'passed' } : { result: 'failed', reason: guard.error };
}

/**
 * @param pushed - Push to an existing PR / 既存 PR への push の結果
 * @returns Recorded end / 段の終了
 */
export function pushEnd(pushed: { success: boolean; error?: string }): StageEnd {
  return pushed.success ? { result: 'passed' } : { result: 'failed', reason: pushed.error };
}

/**
 * @param stopped - Result the PR stage returned early, or null / 早期終了の結果
 * @param result - Shared publication result the stage wrote to / 公開結果
 * @param isNoChange - The pipeline's own "nothing to publish" classifier / 差分なしの判定
 * @returns Recorded end / 段の終了
 */
export function prCreationEnd(
  stopped: AutoCommitPRResult | null,
  result: AutoCommitPRResult,
  isNoChange: (input: { errorBlob: string; filesChanged: number | undefined }) => boolean,
): StageEnd {
  if (stopped) return { result: 'stopped', reason: stopped.error };
  const pr = result.autoPRResult;
  if (result.outageWait === 'waiting') return { result: 'held', reason: pr?.error };
  if (pr?.success) return { result: 'passed' };
  const benign =
    pr?.error === PR_CREATION_IN_FLIGHT_ERROR ||
    isNoChange({
      errorBlob: pr?.error ?? '',
      filesChanged: result.autoCommitResult?.filesChanged,
    });
  return { result: benign ? 'skipped' : 'failed', reason: pr?.error };
}

/**
 * Tells a review that gave no verdict apart from one that did.
 *
 * @param review - Jury result; null when the review threw / 審査結果（例外は null）
 * @returns How to record the stage, or null for a real verdict / 判定が無い場合の段の終了
 */
export function diffReviewGap(
  review: { verdict: string; unknownReason?: string; unavailableRisk?: unknown } | null,
): StageEnd | null {
  const unread = (reason: string): StageEnd => ({ result: 'unreviewed', reason });
  if (!review) return unread('レビューが例外で終了しました');
  if (review.verdict !== 'unknown') return null;
  if (review.unknownReason === 'error') return unread('レビューが例外で終了しました');
  if (review.unknownReason === 'disabled') {
    return unread('レビューが無効か、worktree がありません');
  }
  if (review.unknownReason || review.unavailableRisk) {
    return unread('レビュー役の判定が得られませんでした');
  }
  // Only the empty-diff return carries neither field: there was nothing to read.
  return { result: 'skipped', reason: 'レビュー対象の差分がありません' };
}

/**
 * @param outcome - What the CLI gate did; null when the verdict was discarded / CLI の結果
 * @param gap - {@link diffReviewGap} of the review that let it through / 判定が無い場合の終了
 * @returns Recorded end / 段の終了
 */
export function cliDiffReviewEnd(
  outcome: string | null | undefined,
  gap: StageEnd | null | undefined,
): StageEnd {
  if (outcome === 'passed') return gap ?? { result: 'passed' };
  return { result: outcome ? 'stopped' : 'skipped' };
}

/**
 * @param review - HTTP adversarial review outcome / 差分レビューの結果
 * @param reviewedStatus - Status the save was reviewing / 審査対象の状態
 * @param isConflictResolutionTask - Conflict tasks skip the jury / 競合解消タスクは省略
 * @returns Recorded end / 段の終了
 */
export function httpDiffReviewEnd(
  review: {
    newStatus?: string;
    verifyGateBlocked: boolean;
    staleVerifyRequest: boolean;
    reviewGap?: StageEnd;
  },
  reviewedStatus: string,
  isConflictResolutionTask: boolean,
): StageEnd {
  if (isConflictResolutionTask) return { result: 'skipped', reason: 'conflict resolution task' };
  if (review.staleVerifyRequest) return { result: 'skipped', reason: 'stale verify request' };
  const stopped = review.verifyGateBlocked || review.newStatus !== reviewedStatus;
  return stopped
    ? { result: 'stopped', reason: '差分レビューがこの検証を止めました' }
    : (review.reviewGap ?? { result: 'passed' });
}
