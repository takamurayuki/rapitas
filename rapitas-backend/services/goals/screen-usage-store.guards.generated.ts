/**
 * screen-usage-store.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { ScreenUsageChoice } from './screen-usage-store';
import { SCREEN_USAGE_CHOICES } from './screen-usage-store';

import { isOneOf } from '../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to ScreenUsageChoice.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid ScreenUsageChoice. / 有効なScreenUsageChoiceの場合true
 */
export function isScreenUsageChoice(s: unknown): s is ScreenUsageChoice {
  return isOneOf(s, SCREEN_USAGE_CHOICES);
}

/**
 * Narrows a DB string (or null/undefined) to ScreenUsageChoice, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'useful'`. / 無効時に返す値
 * @returns A valid ScreenUsageChoice. / 有効なScreenUsageChoice
 */
export function narrowScreenUsageChoice(
  s: string | null | undefined,
  fallback: ScreenUsageChoice = 'useful',
): ScreenUsageChoice {
  return isScreenUsageChoice(s) ? s : fallback;
}
