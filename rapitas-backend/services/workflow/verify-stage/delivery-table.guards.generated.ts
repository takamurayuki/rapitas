/**
 * delivery-table.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { PostVerifyState } from './delivery-table';
import { POST_VERIFY_STATES } from './delivery-table';

import { isOneOf } from '../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to PostVerifyState.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid PostVerifyState. / 有効なPostVerifyStateの場合true
 */
export function isPostVerifyState(s: unknown): s is PostVerifyState {
  return isOneOf(s, POST_VERIFY_STATES);
}

/**
 * Narrows a DB string (or null/undefined) to PostVerifyState, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'pr_preparing'`. / 無効時に返す値
 * @returns A valid PostVerifyState. / 有効なPostVerifyState
 */
export function narrowPostVerifyState(
  s: string | null | undefined,
  fallback: PostVerifyState = 'pr_preparing',
): PostVerifyState {
  return isPostVerifyState(s) ? s : fallback;
}
