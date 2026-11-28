/**
 * verifier-model-eligibility
 *
 * Pure judgement of whether one model may review one executor's work: the
 * model must be registered in the tier table, current, allowed in the review
 * column, and at least the executor's tier (追補5: レビュー役 ≧ 実行役). Shared by
 * the after-run gate (verifier-eligibility.ts) and the before-launch budget
 * guard (budget-dispatch-guard.ts) so both apply the same rule. Not
 * responsible for finding the model or the executor.
 */
import { findModelEntry, tierAtLeast, type AnyTier } from '../ai/model-tier-table/tier-table';
import type { ExecutorRef } from '../ai/model-tier-table/seat-planner';

/** Why a model may not review. `below_executor` is the only one a budget cap causes. */
export type ReviewIneligibleKind = 'unregistered' | 'not_review' | 'below_executor';

/** Outcome of {@link judgeModelForReview}. */
export type ModelReviewVerdict =
  | { ok: true; tier: AnyTier }
  | { ok: false; kind: ReviewIneligibleKind; reason: string };

/** A dated snapshot (`…-20261101`) is judged as the row it snapshots. */
function entryOf(model: string) {
  return findModelEntry(model) ?? findModelEntry(model.replace(/-\d{8}$/, ''));
}

/**
 * Judge whether `model` may review the work of `executor` in `role`.
 *
 * @param role - Review role name, used in the reason / レビュー役のロール名
 * @param model - Model id the review runs (or would run) on / レビューのモデル
 * @param executor - The implementer (unverified counts as premium) / 実行役
 * @returns ok with the model's tier, or the reason it may not review / 判定
 */
export function judgeModelForReview(
  role: string,
  model: string,
  executor: ExecutorRef,
): ModelReviewVerdict {
  const entry = entryOf(model);
  if (!entry) {
    return {
      ok: false,
      kind: 'unregistered',
      reason: `${role} のモデル ${model} はティア表に登録がなく、レビューに置けない`,
    };
  }
  if (entry.status !== 'current' || !entry.roles.review) {
    return {
      ok: false,
      kind: 'not_review',
      reason: `${role} のモデル ${model}（${entry.tier}）はティア表でレビュー不可`,
    };
  }
  if (executor.tier !== 'free' && !tierAtLeast(entry.tier, executor.tier)) {
    const who = executor.verified
      ? `実行役 ${executor.modelId}（${executor.tier}）`
      : '実行役（実行記録で未確認のため premium とみなす）';
    return {
      ok: false,
      kind: 'below_executor',
      reason: `${role} のモデル ${model}（${entry.tier}）が${who}を下回る`,
    };
  }
  return { ok: true, tier: entry.tier };
}
