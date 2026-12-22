/**
 * pinned-roles
 *
 * Resolves the model of roles that used to hard-code a modelId (self-review
 * aggregator, weekly review, prompt comparison) to the newest current row of a
 * vendor family in the effective table (shipped table + model-overrides.json).
 * It does not decide which family a role uses; callers name it.
 */
import { createLogger } from '../../../config/logger';
import { latestModelInFamily } from './tier-table';

const log = createLogger('ai:pinned-roles');

/** Shipped fallbacks used when the effective table has no row for the family. */
export const PINNED_FALLBACKS = {
  aggregator: 'claude-sonnet-5-5',
  weeklyReview: 'claude-haiku-4-5-20251001',
  comparison: 'claude-sonnet-5',
} as const;

/**
 * Newest Claude model of a family, or the shipped value when the family is absent.
 *
 * @param family - Claude family such as `sonnet` / 系統
 * @param fallback - Shipped modelId used when no row exists / 一覧に無いときの出荷時の値
 * @returns modelId to call / 使うモデルID
 */
export function latestClaudeModelId(family: string, fallback: string): string {
  try {
    const row = latestModelInFamily('anthropic', family);
    if (row) return row.modelId;
    log.warn(
      { family, fallback },
      '[pinned-roles] family missing in effective table; using shipped value',
    );
  } catch (err) {
    log.warn({ err, family, fallback }, '[pinned-roles] lookup failed; using shipped value');
  }
  return fallback;
}

/** Self-review panel aggregator: newest sonnet / 自己レビューのまとめ役。呼び出しごとに引く。 */
export const getAggregatorModel = (): string =>
  latestClaudeModelId('sonnet', PINNED_FALLBACKS.aggregator);

/** Weekly review narrator: newest haiku / 週次レビュー。 */
export const getWeeklyReviewModel = (): string =>
  latestClaudeModelId('haiku', PINNED_FALLBACKS.weeklyReview);

/** Prompt comparison shadow runs: newest sonnet / 比較実行。 */
export const getComparisonModel = (): string =>
  latestClaudeModelId('sonnet', PINNED_FALLBACKS.comparison);
