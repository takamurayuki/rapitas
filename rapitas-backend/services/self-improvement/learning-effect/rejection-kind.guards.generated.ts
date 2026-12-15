/**
 * rejection-kind.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { RejectionKind } from './rejection-kind';
import { REJECTION_KINDS } from './rejection-kind';

import { isOneOf } from '../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to RejectionKind.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid RejectionKind. / 有効なRejectionKindの場合true
 */
export function isRejectionKind(s: unknown): s is RejectionKind {
  return isOneOf(s, REJECTION_KINDS);
}

/**
 * Narrows a DB string (or null/undefined) to RejectionKind, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'merge_conflict'`. / 無効時に返す値
 * @returns A valid RejectionKind. / 有効なRejectionKind
 */
export function narrowRejectionKind(
  s: string | null | undefined,
  fallback: RejectionKind = 'merge_conflict',
): RejectionKind {
  return isRejectionKind(s) ? s : fallback;
}
