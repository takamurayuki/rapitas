/**
 * stage-types.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { VerifyStage } from './stage-types';
import { VERIFY_STAGES } from './stage-types';

import { isOneOf } from '../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to VerifyStage.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid VerifyStage. / 有効なVerifyStageの場合true
 */
export function isVerifyStage(s: unknown): s is VerifyStage {
  return isOneOf(s, VERIFY_STAGES);
}

/**
 * Narrows a DB string (or null/undefined) to VerifyStage, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'diff_review'`. / 無効時に返す値
 * @returns A valid VerifyStage. / 有効なVerifyStage
 */
export function narrowVerifyStage(
  s: string | null | undefined,
  fallback: VerifyStage = 'diff_review',
): VerifyStage {
  return isVerifyStage(s) ? s : fallback;
}
