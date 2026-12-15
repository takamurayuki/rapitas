/**
 * answer-record-types.guards.generated
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:type-guards`
 * ソース: scripts/gen-type-guards.ts
 *
 * 命名規約:
 *   is*     — 型ガード: unknown 値が対象型かを boolean で返す
 *   narrow* — narrowing: DB 等からの raw string を対象型へ変換し、不正値を fallback で返す
 */

import type { AnswerCause, AskRapiOutcome, AskRapiReason } from './answer-record-types';
import { ANSWER_CAUSES, ASK_RAPI_OUTCOMES, ASK_RAPI_REASONS } from './answer-record-types';

import { isOneOf } from '../../../utils/common/type-guards';

/**
 * Type guard: narrows an unknown value to AnswerCause.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid AnswerCause. / 有効なAnswerCauseの場合true
 */
export function isAnswerCause(s: unknown): s is AnswerCause {
  return isOneOf(s, ANSWER_CAUSES);
}

/**
 * Narrows a DB string (or null/undefined) to AnswerCause, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'question_resolved'`. / 無効時に返す値
 * @returns A valid AnswerCause. / 有効なAnswerCause
 */
export function narrowAnswerCause(
  s: string | null | undefined,
  fallback: AnswerCause = 'question_resolved',
): AnswerCause {
  return isAnswerCause(s) ? s : fallback;
}

/**
 * Type guard: narrows an unknown value to AskRapiOutcome.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid AskRapiOutcome. / 有効なAskRapiOutcomeの場合true
 */
export function isAskRapiOutcome(s: unknown): s is AskRapiOutcome {
  return isOneOf(s, ASK_RAPI_OUTCOMES);
}

/**
 * Narrows a DB string (or null/undefined) to AskRapiOutcome, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'pending'`. / 無効時に返す値
 * @returns A valid AskRapiOutcome. / 有効なAskRapiOutcome
 */
export function narrowAskRapiOutcome(
  s: string | null | undefined,
  fallback: AskRapiOutcome = 'pending',
): AskRapiOutcome {
  return isAskRapiOutcome(s) ? s : fallback;
}

/**
 * Type guard: narrows an unknown value to AskRapiReason.
 *
 * @param s - Value to test. / 検査する値
 * @returns True when `s` is a valid AskRapiReason. / 有効なAskRapiReasonの場合true
 */
export function isAskRapiReason(s: unknown): s is AskRapiReason {
  return isOneOf(s, ASK_RAPI_REASONS);
}

/**
 * Narrows a DB string (or null/undefined) to AskRapiReason, returning a fallback
 * when the value is absent or unrecognised.
 *
 * @param s - Raw value from the database. / DBからの生の値
 * @param fallback - Value to return when `s` is invalid. Defaults to `'unparseable'`. / 無効時に返す値
 * @returns A valid AskRapiReason. / 有効なAskRapiReason
 */
export function narrowAskRapiReason(
  s: string | null | undefined,
  fallback: AskRapiReason = 'unparseable',
): AskRapiReason {
  return isAskRapiReason(s) ? s : fallback;
}
