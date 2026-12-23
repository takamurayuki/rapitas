/**
 * RoadmapRecommendation
 *
 * Ties a question's recommendation back to one of its choices, because the
 * screen only marks a choice that equals it exactly.
 * Not responsible for shaping the question — see `roadmap-resolve.ts`.
 */

// A dot or comma between two digits stays: without it 1.5 would read as 15.
const IGNORED = /[、。！？!?]|(?<!\p{Nd})[.,．，]|[.,．，](?!\p{Nd})/gu;

// Spaces go first so that "1. 5" still has its point between two digits.
const comparable = (text: string): string => text.replace(/\s+/g, '').replace(IGNORED, '');

/**
 * Find the choice a recommendation means.
 *
 * Only spacing and punctuation are forgiven; a different particle or bracket
 * can change the meaning, so those are left unmatched.
 *
 * @param recommended - What the model recommended / モデルが返した推奨
 * @param options - The choices as they will be shown / 画面に出る選択肢
 * @returns The matching choice, or undefined when none or several match /
 *   一致した選択肢。無い場合や複数ある場合は undefined
 */
export function matchRecommendation(
  recommended: string,
  options: readonly string[],
): string | undefined {
  if (options.includes(recommended)) return recommended;
  const wanted = comparable(recommended);
  if (!wanted) return undefined;
  const matches = options.filter((option) => comparable(option) === wanted);
  return matches.length === 1 ? matches[0] : undefined;
}
