/**
 * intent-shadow-records.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { IntentShadowSkipReason } from './intent-shadow-records';
import { INTENT_SHADOW_SKIP_REASONS } from './intent-shadow-records';

import { isOneOf } from '../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to IntentShadowSkipReason.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid IntentShadowSkipReason. / 有効なIntentShadowSkipReasonの場合true
 */
export function isIntentShadowSkipReason(s: unknown): s is IntentShadowSkipReason {
  return isOneOf(s, INTENT_SHADOW_SKIP_REASONS);
}

/**
 * Narrows a DB string (or null/undefined) to IntentShadowSkipReason, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'baseline_not_cli'`. / 無効時に返す値
 * @returns A valid IntentShadowSkipReason. / 有効なIntentShadowSkipReason
 */
export function narrowIntentShadowSkipReason(
  s: string | null | undefined,
  fallback: IntentShadowSkipReason = 'baseline_not_cli',
): IntentShadowSkipReason {
  return isIntentShadowSkipReason(s) ? s : fallback;
}
