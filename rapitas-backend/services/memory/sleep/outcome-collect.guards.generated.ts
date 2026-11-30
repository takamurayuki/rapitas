/**
 * outcome-collect.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { OutcomeClass } from './outcome-collect';
import { OUTCOME_ORDER } from './outcome-collect';

import { isOneOf } from '../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to OutcomeClass.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid OutcomeClass. / 有効なOutcomeClassの場合true
 */
export function isOutcomeClass(s: unknown): s is OutcomeClass {
  return isOneOf(s, OUTCOME_ORDER);
}

/**
 * Narrows a DB string (or null/undefined) to OutcomeClass, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'completed'`. / 無効時に返す値
 * @returns A valid OutcomeClass. / 有効なOutcomeClass
 */
export function narrowOutcomeClass(
  s: string | null | undefined,
  fallback: OutcomeClass = 'completed',
): OutcomeClass {
  return isOutcomeClass(s) ? s : fallback;
}
