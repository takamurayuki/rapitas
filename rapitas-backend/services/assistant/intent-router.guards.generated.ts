/**
 * intent-router.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { ModelIntent, RuleIntent } from './intent-router';
import { ROUTABLE_INTENTS, RULE_INTENTS } from './intent-router';

import { isOneOf } from '../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to ModelIntent.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid ModelIntent. / 有効なModelIntentの場合true
 */
export function isModelIntent(s: unknown): s is ModelIntent {
  return isOneOf(s, ROUTABLE_INTENTS);
}

/**
 * Narrows a DB string (or null/undefined) to ModelIntent, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'watch'`. / 無効時に返す値
 * @returns A valid ModelIntent. / 有効なModelIntent
 */
export function narrowModelIntent(
  s: string | null | undefined,
  fallback: ModelIntent = 'watch',
): ModelIntent {
  return isModelIntent(s) ? s : fallback;
}

/**
 * Type guard: narrows an unknown value to RuleIntent.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid RuleIntent. / 有効なRuleIntentの場合true
 */
export function isRuleIntent(s: unknown): s is RuleIntent {
  return isOneOf(s, RULE_INTENTS);
}

/**
 * Narrows a DB string (or null/undefined) to RuleIntent, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'status'`. / 無効時に返す値
 * @returns A valid RuleIntent. / 有効なRuleIntent
 */
export function narrowRuleIntent(
  s: string | null | undefined,
  fallback: RuleIntent = 'status',
): RuleIntent {
  return isRuleIntent(s) ? s : fallback;
}
