/**
 * recommendation-guard.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { DeviationSourceKind } from './recommendation-guard';
import { DEVIATION_SOURCE_KINDS } from './recommendation-guard';

import { isOneOf } from '../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to DeviationSourceKind.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid DeviationSourceKind. / 有効なDeviationSourceKindの場合true
 */
export function isDeviationSourceKind(s: unknown): s is DeviationSourceKind {
  return isOneOf(s, DEVIATION_SOURCE_KINDS);
}

/**
 * Narrows a DB string (or null/undefined) to DeviationSourceKind, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'question'`. / 無効時に返す値
 * @returns A valid DeviationSourceKind. / 有効なDeviationSourceKind
 */
export function narrowDeviationSourceKind(
  s: string | null | undefined,
  fallback: DeviationSourceKind = 'question',
): DeviationSourceKind {
  return isDeviationSourceKind(s) ? s : fallback;
}
