/**
 * tick-stage-timer.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { TickStageName } from './tick-stage-timer';
import { TICK_STAGES } from './tick-stage-timer';

import { isOneOf } from '../../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to TickStageName.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid TickStageName. / 有効なTickStageNameの場合true
 */
export function isTickStageName(s: unknown): s is TickStageName {
  return isOneOf(s, TICK_STAGES);
}

/**
 * Narrows a DB string (or null/undefined) to TickStageName, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'repair_check'`. / 無効時に返す値
 * @returns A valid TickStageName. / 有効なTickStageName
 */
export function narrowTickStageName(
  s: string | null | undefined,
  fallback: TickStageName = 'repair_check',
): TickStageName {
  return isTickStageName(s) ? s : fallback;
}
