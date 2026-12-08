/**
 * preference-guard
 *
 * How a learned-preference row is recognised, what marks it as confirmed by the
 * user, and the filter that keeps it away from automatic knowledge processing.
 * Not responsible for reading or writing any row (preference-store.ts does).
 * A leaf module: every memory module imports it, so it must not import them back.
 */
import { createContentHash } from '../../memory/utils';
import { normalizeForMatch } from '../../memory/text-similarity';

// NOTE: the generic knowledge create/update routes do not accept sourceRef or
// validationMethod, so neither the prefix nor the marker can be set through them.
export const PREFERENCE_SOURCE_REF_PREFIX = 'rapi_pref:';
export const USER_CONFIRMED_PREFIX = 'user_confirmed:';
export const PREFERENCE_TAG = 'rapi_preference';

/** The columns that decide whether a preference may be told to ラピ. */
export interface PreferenceState {
  sourceRef: string | null;
  category: string;
  validationStatus: string;
  forgettingStage: string;
  validationMethod: string | null;
  content: string;
}

/**
 * Whether the row is a preference learned from the user's actions.
 *
 * @param row - Row with its sourceRef / sourceRef を持つ行
 * @returns True for rows this feature owns / この機能が持つ行なら true
 */
export function isLearnedPreference(row: { sourceRef: string | null }): boolean {
  return row.sourceRef?.startsWith(PREFERENCE_SOURCE_REF_PREFIX) ?? false;
}

/**
 * The validationMethod value recorded when the user confirms this exact text.
 *
 * @param content - Text the user saw / 利用者が見た本文
 * @returns Marker bound to the text / 本文に結び付いた印
 */
export function confirmationMarker(content: string): string {
  return `${USER_CONFIRMED_PREFIX}${createContentHash(content)}`;
}

/**
 * Whether the user confirmed the text the row holds right now. Status alone is
 * not enough: automatic validation and contradiction resolution also write
 * 'validated', and a generic update can rewrite the text afterwards.
 *
 * @param row - Current row values / 現在の行の値
 * @returns True only for an unchanged, user-confirmed preference / 利用者が確認し本文が不変なら true
 */
export function isUserConfirmed(row: PreferenceState): boolean {
  return (
    isLearnedPreference(row) &&
    row.category === 'preference' &&
    row.validationStatus === 'validated' &&
    row.forgettingStage !== 'archived' &&
    row.validationMethod === confirmationMarker(row.content)
  );
}

/**
 * Tag remembering a wording this row has had, so a later extraction of the same
 * wording is recognised even after the user corrected the row.
 *
 * @param content - Wording to remember / 覚えておく言い回し
 * @returns `seen:` tag / seen タグ
 */
export function seenTag(content: string): string {
  return `seen:${createContentHash(normalizeForMatch(content))}`;
}

/**
 * Prisma condition excluding learned preferences; put it under `AND`.
 *
 * NOTE: the explicit `sourceRef: null` branch is required. In SQL,
 * NOT (NULL LIKE ...) is not true, so the NOT branch alone would drop every
 * ordinary entry without a sourceRef from recall, forgetting and consolidation.
 * Built anew on each call so no caller can mutate a shared object.
 *
 * @returns Where fragment / where の部品
 */
export function notLearnedPreference() {
  return {
    OR: [{ sourceRef: null }, { NOT: { sourceRef: { startsWith: PREFERENCE_SOURCE_REF_PREFIX } } }],
  };
}
