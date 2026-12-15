/**
 * open-decision-recommendation-rules.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { RecommendationRuleId } from './open-decision-recommendation-rules';
import { RECOMMENDATION_RULE_IDS } from './open-decision-recommendation-rules';

import { isOneOf } from '../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to RecommendationRuleId.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid RecommendationRuleId. / 有効なRecommendationRuleIdの場合true
 */
export function isRecommendationRuleId(s: unknown): s is RecommendationRuleId {
  return isOneOf(s, RECOMMENDATION_RULE_IDS);
}

/**
 * Narrows a DB string (or null/undefined) to RecommendationRuleId, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'constraints'`. / 無効時に返す値
 * @returns A valid RecommendationRuleId. / 有効なRecommendationRuleId
 */
export function narrowRecommendationRuleId(
  s: string | null | undefined,
  fallback: RecommendationRuleId = 'constraints',
): RecommendationRuleId {
  return isRecommendationRuleId(s) ? s : fallback;
}
