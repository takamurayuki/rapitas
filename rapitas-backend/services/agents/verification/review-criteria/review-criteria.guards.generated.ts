/**
 * review-criteria.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { ScenarioPerspective } from './review-criteria';
import { SCENARIO_PERSPECTIVES } from './review-criteria';

import { isOneOf } from '../../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to ScenarioPerspective.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid ScenarioPerspective. / 有効なScenarioPerspectiveの場合true
 */
export function isScenarioPerspective(s: unknown): s is ScenarioPerspective {
  return isOneOf(s, SCENARIO_PERSPECTIVES);
}

/**
 * Narrows a DB string (or null/undefined) to ScenarioPerspective, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'main'`. / 無効時に返す値
 * @returns A valid ScenarioPerspective. / 有効なScenarioPerspective
 */
export function narrowScenarioPerspective(
  s: string | null | undefined,
  fallback: ScenarioPerspective = 'main',
): ScenarioPerspective {
  return isScenarioPerspective(s) ? s : fallback;
}
