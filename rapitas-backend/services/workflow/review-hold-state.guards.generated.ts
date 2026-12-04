/**
 * review-hold-state.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { HeldWorkflowStatus } from './review-hold-state';
import { HELD_WORKFLOW_STATUSES } from './review-hold-state';

import { isOneOf } from '../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to HeldWorkflowStatus.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid HeldWorkflowStatus. / 有効なHeldWorkflowStatusの場合true
 */
export function isHeldWorkflowStatus(s: unknown): s is HeldWorkflowStatus {
  return isOneOf(s, HELD_WORKFLOW_STATUSES);
}

/**
 * Narrows a DB string (or null/undefined) to HeldWorkflowStatus, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'in_progress'`. / 無効時に返す値
 * @returns A valid HeldWorkflowStatus. / 有効なHeldWorkflowStatus
 */
export function narrowHeldWorkflowStatus(
  s: string | null | undefined,
  fallback: HeldWorkflowStatus = 'in_progress',
): HeldWorkflowStatus {
  return isHeldWorkflowStatus(s) ? s : fallback;
}
