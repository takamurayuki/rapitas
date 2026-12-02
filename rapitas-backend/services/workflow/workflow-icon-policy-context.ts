/**
 * WorkflowIconPolicyContext
 *
 * Builds the implementer's "read ICON_POLICY.md" prompt section when the plan
 * (or research, in lightweight mode) touches lucide icons in a .tsx file.
 * ICON_POLICY.md is no longer @-imported by .claude/CLAUDE.md (46KB re-read on
 * every turn), so this section is how the implementer learns when to open it.
 * Not responsible for detecting collisions — the `local/no-icon-collision` lint
 * rule does that.
 */
import { createLogger } from '../../config/logger';

const log = createLogger('workflow:icon-policy-context');

const ICON_WORDING = /lucide|アイコン|ICON_POLICY/i;
const TSX_PATH = /[\w./\@-]+\.tsx\b/;

/**
 * Decides whether the text describes work on lucide icons in a .tsx file.
 * Both signals are required: a bare .tsx would fire on every UI task and cancel
 * the token saving, and icon wording with only .ts paths does not touch the UI.
 *
 * @param text - plan.md or research.md content. / plan.md または research.md の本文
 * @returns True when icon wording and a .tsx path both appear. / 両方あれば true
 */
export function touchesLucideIcons(text: string | null | undefined): boolean {
  if (!text) return false;
  return ICON_WORDING.test(text) && TSX_PATH.test(text);
}

/**
 * Builds the ICON_POLICY.md pointer section. Uses plan when present, otherwise
 * research (lightweight mode has no plan). Best-effort: any failure yields ''.
 *
 * @param plan - plan.md content or null. / plan.md の内容
 * @param research - research.md content or null. / research.md の内容
 * @param language - Prompt language. / プロンプト言語
 * @returns Markdown section or empty string. / セクション文字列
 */
export function buildIconPolicySection(
  plan: string | null | undefined,
  research: string | null | undefined,
  language: 'ja' | 'en' = 'ja',
): string {
  try {
    // NOTE: `||` not `??` — an empty plan.md must fall back to research like a missing one.
    if (!touchesLucideIcons(plan || research)) return '';
    log.info('[icon-policy-context] ICON_POLICY.md pointer injected into implementer context');
    return language === 'ja'
      ? '## アイコン作業の注意\n\nこの計画は lucide のアイコンを触る .tsx を含みます。アイコンを追加・変更する前に `.claude/ICON_POLICY.md` を読み、同じ意味には同じグリフ、別の意味には別のグリフを使ってください（`local/no-icon-collision` の lint も見張っています）。'
      : '## Icon work notice\n\nThis plan touches lucide icons in a .tsx file. Read `.claude/ICON_POLICY.md` before adding or changing an icon: one meaning, one glyph (the `local/no-icon-collision` lint rule also watches this).';
  } catch (err) {
    log.debug({ err }, '[icon-policy-context] Failed to build icon policy section');
    return '';
  }
}
