/**
 * watch-metrics-ci.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { CiCause } from './watch-metrics-ci';
import { CI_CAUSES } from './watch-metrics-ci';

import { isOneOf } from '../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to CiCause.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid CiCause. / 有効なCiCauseの場合true
 */
export function isCiCause(s: unknown): s is CiCause {
  return isOneOf(s, CI_CAUSES);
}

/**
 * Narrows a DB string (or null/undefined) to CiCause, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'agent'`. / 無効時に返す値
 * @returns A valid CiCause. / 有効なCiCause
 */
export function narrowCiCause(s: string | null | undefined, fallback: CiCause = 'agent'): CiCause {
  return isCiCause(s) ? s : fallback;
}
