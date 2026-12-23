/**
 * open-screen.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { OpenScreenKind } from './open-screen';
import { OPEN_SCREEN_KINDS } from './open-screen';

import { isOneOf } from '../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to OpenScreenKind.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid OpenScreenKind. / 有効なOpenScreenKindの場合true
 */
export function isOpenScreenKind(s: unknown): s is OpenScreenKind {
  return isOneOf(s, OPEN_SCREEN_KINDS);
}

/**
 * Narrows a DB string (or null/undefined) to OpenScreenKind, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'goal'`. / 無効時に返す値
 * @returns A valid OpenScreenKind. / 有効なOpenScreenKind
 */
export function narrowOpenScreenKind(
  s: string | null | undefined,
  fallback: OpenScreenKind = 'goal',
): OpenScreenKind {
  return isOpenScreenKind(s) ? s : fallback;
}
