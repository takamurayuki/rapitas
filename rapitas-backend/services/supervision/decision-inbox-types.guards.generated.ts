/**
 * decision-inbox-types.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { DecisionKind } from './decision-inbox-types';
import { DECISION_KINDS } from './decision-inbox-types';

import { isOneOf } from '../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to DecisionKind.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid DecisionKind. / 有効なDecisionKindの場合true
 */
export function isDecisionKind(s: unknown): s is DecisionKind {
  return isOneOf(s, DECISION_KINDS);
}

/**
 * Narrows a DB string (or null/undefined) to DecisionKind, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'protectedPathPr'`. / 無効時に返す値
 * @returns A valid DecisionKind. / 有効なDecisionKind
 */
export function narrowDecisionKind(
  s: string | null | undefined,
  fallback: DecisionKind = 'protectedPathPr',
): DecisionKind {
  return isDecisionKind(s) ? s : fallback;
}
