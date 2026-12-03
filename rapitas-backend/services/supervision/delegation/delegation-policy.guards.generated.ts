/**
 * delegation-policy.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { DelegationKind } from './delegation-policy';
import { DELEGATION_KINDS } from './delegation-policy';

import { isOneOf } from '../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to DelegationKind.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid DelegationKind. / 有効なDelegationKindの場合true
 */
export function isDelegationKind(s: unknown): s is DelegationKind {
  return isOneOf(s, DELEGATION_KINDS);
}

/**
 * Narrows a DB string (or null/undefined) to DelegationKind, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'criteria_adoption'`. / 無効時に返す値
 * @returns A valid DelegationKind. / 有効なDelegationKind
 */
export function narrowDelegationKind(
  s: string | null | undefined,
  fallback: DelegationKind = 'criteria_adoption',
): DelegationKind {
  return isDelegationKind(s) ? s : fallback;
}
