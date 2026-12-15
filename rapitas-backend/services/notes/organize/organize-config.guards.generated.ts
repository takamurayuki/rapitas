/**
 * organize-config.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type {
  OrganizeSource,
  OrganizeTrigger,
  OrganizeRunStatus,
  OrganizeDeferredReason,
} from './organize-config';
import {
  ORGANIZE_SOURCES,
  ORGANIZE_TRIGGERS,
  ORGANIZE_RUN_STATUSES,
  ORGANIZE_DEFERRED_REASONS,
} from './organize-config';

import { isOneOf } from '../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to OrganizeSource.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid OrganizeSource. / 有効なOrganizeSourceの場合true
 */
export function isOrganizeSource(s: unknown): s is OrganizeSource {
  return isOneOf(s, ORGANIZE_SOURCES);
}

/**
 * Narrows a DB string (or null/undefined) to OrganizeSource, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'manual'`. / 無効時に返す値
 * @returns A valid OrganizeSource. / 有効なOrganizeSource
 */
export function narrowOrganizeSource(
  s: string | null | undefined,
  fallback: OrganizeSource = 'manual',
): OrganizeSource {
  return isOrganizeSource(s) ? s : fallback;
}

/**
 * Type guard: narrows an unknown value to OrganizeTrigger.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid OrganizeTrigger. / 有効なOrganizeTriggerの場合true
 */
export function isOrganizeTrigger(s: unknown): s is OrganizeTrigger {
  return isOneOf(s, ORGANIZE_TRIGGERS);
}

/**
 * Narrows a DB string (or null/undefined) to OrganizeTrigger, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'manual'`. / 無効時に返す値
 * @returns A valid OrganizeTrigger. / 有効なOrganizeTrigger
 */
export function narrowOrganizeTrigger(
  s: string | null | undefined,
  fallback: OrganizeTrigger = 'manual',
): OrganizeTrigger {
  return isOrganizeTrigger(s) ? s : fallback;
}

/**
 * Type guard: narrows an unknown value to OrganizeRunStatus.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid OrganizeRunStatus. / 有効なOrganizeRunStatusの場合true
 */
export function isOrganizeRunStatus(s: unknown): s is OrganizeRunStatus {
  return isOneOf(s, ORGANIZE_RUN_STATUSES);
}

/**
 * Narrows a DB string (or null/undefined) to OrganizeRunStatus, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'running'`. / 無効時に返す値
 * @returns A valid OrganizeRunStatus. / 有効なOrganizeRunStatus
 */
export function narrowOrganizeRunStatus(
  s: string | null | undefined,
  fallback: OrganizeRunStatus = 'running',
): OrganizeRunStatus {
  return isOrganizeRunStatus(s) ? s : fallback;
}

/**
 * Type guard: narrows an unknown value to OrganizeDeferredReason.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid OrganizeDeferredReason. / 有効なOrganizeDeferredReasonの場合true
 */
export function isOrganizeDeferredReason(s: unknown): s is OrganizeDeferredReason {
  return isOneOf(s, ORGANIZE_DEFERRED_REASONS);
}

/**
 * Narrows a DB string (or null/undefined) to OrganizeDeferredReason, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'move_cap'`. / 無効時に返す値
 * @returns A valid OrganizeDeferredReason. / 有効なOrganizeDeferredReason
 */
export function narrowOrganizeDeferredReason(
  s: string | null | undefined,
  fallback: OrganizeDeferredReason = 'move_cap',
): OrganizeDeferredReason {
  return isOrganizeDeferredReason(s) ? s : fallback;
}
