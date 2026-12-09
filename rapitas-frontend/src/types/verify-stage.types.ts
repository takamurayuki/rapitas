/**
 * verify-stage.types
 *
 * The fixed lists of post-verify stage names the UI accepts from the backend
 * (verify-stage/stage-types.ts, card-stage.ts). A value outside a list must not
 * become part of a translation key.
 */

/** Stages between a saved verify.md and the published PR, in pipeline order. */
export const VERIFY_STAGES = [
  'diff_review',
  'pre_save_check',
  'local_commit',
  'harness_sync',
  'verification_gate',
  'base_sync',
  'base_sync_gate',
  'reverification_gate',
  'push',
  'pr_creation',
] as const;

export type VerifyStage = (typeof VERIFY_STAGES)[number];

/** The step of that work a task card names. */
export const CARD_STAGES = ['check', 'sync', 'recheck', 'publish'] as const;

export type CardStage = (typeof CARD_STAGES)[number];

/**
 * @param value - A stage name from a response / 応答の段の名前
 * @returns Whether it is on the list / 一覧にあるか
 */
export function isVerifyStage(value: unknown): value is VerifyStage {
  return (VERIFY_STAGES as readonly unknown[]).includes(value);
}

/**
 * @param value - `publicationStage` from a response / 応答のカードの段階
 * @returns Whether it is on the list / 一覧にあるか
 */
export function isCardStage(value: unknown): value is CardStage {
  return (CARD_STAGES as readonly unknown[]).includes(value);
}
