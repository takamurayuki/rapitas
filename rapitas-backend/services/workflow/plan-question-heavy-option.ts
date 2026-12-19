/**
 * plan-question-heavy-option
 *
 * Whether a question's recommended option would widen the task — a schema
 * change, a protected-path change or a new dependency — and the marker that
 * leaves such a question to a person. Pure functions only; deciding what to do
 * with a heavy round belongs to plan-question-budget-gate.
 */
import { findProtectedPlanPaths } from './protected-plan-paths';
import type { ParsedQuestionBlock } from './question-options-parser';

/** What makes an option heavy. */
export type HeavyKind = 'schema' | 'protectedPath' | 'dependency';

/** One question whose recommended option is heavy. */
export interface HeavyRecommendation {
  questionId: string;
  key: string;
  kinds: HeavyKind[];
}

// NOTE: The look-behinds keep 配列 / 行列 (arrays) and タスク依存 (task ordering) out.
const COLUMN = '(?<![配行系順直陳整並])(?:列|カラム|テーブル)';
const DEPENDENCY_WORD = '(?<!タスク)(?<!タスクの)依存(?:関係|パッケージ|ライブラリ)?';
const ADD_VERB = '(?:追加|導入|インストール|足[すし]|増や)';

const KEYWORDS: Record<HeavyKind, RegExp[]> = {
  schema: [
    /スキーマ(?:の|を|へ|に)?\s*(?:(?:列|項目|フィールド)の)?(?:変更|追加|修正|拡張)/g,
    new RegExp(
      `${COLUMN}(?:の|を|は|も)?\\s*(?:追加|新設|作成|削除|変更|作[るっり]|足[すし]|増や)`,
      'g',
    ),
    /(?:新しい|新規の?)\s*(?:列|カラム|テーブル)/g,
    /マイグレーション/g,
    /\badd(?:s|ing)?\s+(?:an?\s+)?(?:new\s+)?(?:\w+\s+)?(?:column|table)s?\b/gi,
    /\bnew\s+(?:\w+\s+)?(?:column|table)s?\b/gi,
    /\bschema\s+(?:change|migration|update)s?\b/gi,
    /\bchang(?:e|es|ing)\s+(?:the\s+)?(?:\w+\s+)?schema\b/gi,
    /\bmigrations?\b/gi,
    /[\w\-./]*\w\.prisma\b/g,
  ],
  protectedPath: [
    /保護(?:対象の?)?(?:パス|ファイル)(?:の|を|に|へ|も|は)?\s*(?:変更|編集|修正|追加|触れ|触る|触り|手を入れ)/g,
    /\b(?:chang|edit|modif|touch)\w*\s+(?:an?\s+|the\s+)?protected\s+(?:path|file)s?\b/gi,
  ],
  dependency: [
    new RegExp(`${DEPENDENCY_WORD}(?:の|を|は|も)?\\s*${ADD_VERB}`, 'g'),
    new RegExp(`(?:パッケージ|ライブラリ)(?:の|を|は|も)?\\s*${ADD_VERB}`, 'g'),
    /(?:新しい|新規の?)\s*(?:依存(?!順)|パッケージ|ライブラリ)/g,
    /\b(?:bun|npm|pnpm|yarn)\s+(?:add|install|i)\s+[@\w][\w@/.-]*/gi,
    /package\.json[^。]{0,20}?(?:devD|d)ependencies/gi,
    /\badd(?:s|ing)?\s+(?:an?\s+)?(?:new\s+)?(?:[\w@/-]+\s+)?(?:dependency|dependencies|package|library)\b/gi,
    /\bnew\s+(?:dependency|dependencies|package|library)\b/gi,
  ],
};

// NOTE: Anchored right after the match: a negation elsewhere in the sentence
// ("列を追加するが影響はない") must not cancel the change.
const NEGATED_AFTER = new RegExp(
  String.raw`^\s*[」』）)\x60*]*\s*(?:(?:の|は|を|も|が|へ|に)\s*)?` +
    String.raw`(?:(?:追加|変更|導入|作成|新設|削除|編集|修正|インストール)(?:は|を|も)?\s*)?` +
    String.raw`(?:(?:する|を行う)?必要(?:は|が)?\s*(?=ない|なし|ありません))?` +
    String.raw`(?:行わ(?:ない|ず)|行いません|不要|なし|無し|しない|しません|せず|ずに|ず|変えない|変えず|触れない|触れず|触れません|要らない|いらない|ない|ありません)` +
    // "しないと" / "なしでは" / "ずには" state a need, not a negation.
    String.raw`(?!と|では|には)`,
);
const NEGATED_AFTER_EN =
  /^\s*(?:changes?\s+)?(?:(?:is|are|will\s+be)\s+)?(?:not\s+(?:needed|required|necessary)|unnecessary)\b/i;
const NEGATED_BEFORE_EN = /\b(?:no|not|without|avoid|don't|doesn't|never)\b/i;
const EN_WINDOW = 20;

/** Whether the match spanning [start, end) of `sentence` is negated. */
function isNegated(sentence: string, start: number, end: number): boolean {
  const after = sentence.slice(end).replace(/^:\d+(?::\d+)?/, '');
  if (NEGATED_AFTER.test(after) || NEGATED_AFTER_EN.test(after)) return true;
  const before = sentence.slice(Math.max(0, start - EN_WINDOW), start);
  const clause = before.split(/[,.:()、]/).pop() ?? '';
  return NEGATED_BEFORE_EN.test(clause);
}

/** Add the kinds one sentence claims without negating them. */
function judgeSentence(sentence: string, out: Set<HeavyKind>): void {
  const text = sentence.replace(/\\/g, '/');
  for (const path of findProtectedPlanPaths(text)) {
    const at = text.indexOf(path);
    if (at >= 0 && isNegated(text, at, at + path.length)) continue;
    out.add(path.toLowerCase().includes('prisma/schema') ? 'schema' : 'protectedPath');
  }
  for (const kind of Object.keys(KEYWORDS) as HeavyKind[]) {
    for (const re of KEYWORDS[kind]) {
      for (const m of text.matchAll(re)) {
        if (!isNegated(text, m.index, m.index + m[0].length)) out.add(kind);
      }
    }
  }
}

/**
 * The questions whose recommended option is heavy.
 *
 * Only the option's `label`, `consequence` and the `to` of its `criteriaChanges`
 * are read: `recommendedReason` and the body usually describe the REJECTED options.
 *
 * @param block - Parsed `json:options` content / パース済みブロック
 * @returns One entry per heavy question; [] when none / 重い推奨案の一覧
 */
export function findHeavyRecommendations(block: ParsedQuestionBlock): HeavyRecommendation[] {
  return block.questions.flatMap((q) => {
    const option = q.options.find((o) => o.key === q.recommended);
    if (!option) return [];
    const kinds = new Set<HeavyKind>();
    const rewrites = (option.criteriaChanges ?? []).map((c) => c.to);
    for (const text of [option.label, option.consequence ?? '', ...rewrites]) {
      for (const sentence of text.replace(/`/g, '').split(/[。；;\n]/)) {
        judgeSentence(sentence, kinds);
      }
    }
    return kinds.size ? [{ questionId: q.id, key: option.key, kinds: [...kinds] }] : [];
  });
}

const KIND_LABEL: Record<HeavyKind, string> = {
  schema: 'スキーマの変更',
  protectedPath: '保護パスの変更',
  dependency: '新しい依存の追加',
};

/**
 * The section appended to question.md when its heavy rounds wait for a person.
 *
 * @param heavy - Result of {@link findHeavyRecommendations} / 重い推奨案
 * @returns Markdown section ending with the machine-readable marker / 印を含む節
 */
export function buildHumanHoldNote(heavy: HeavyRecommendation[]): string {
  const lines = heavy.map(
    (h) => `- ${h.questionId}（選択肢 ${h.key}）: ${h.kinds.map((k) => KIND_LABEL[k]).join('、')}`,
  );
  const marker = JSON.stringify({ questionIds: heavy.map((h) => h.questionId) });
  return [
    '\n\n## 人の判断待ち（質問の上限到達）',
    '質問が上限に達していますが、推奨案が次に当たるため自動採用せず、人の回答を待ちます。',
    ...lines,
    '',
    `<!-- rapitas:human-hold ${marker} -->`,
  ].join('\n');
}

/**
 * The question ids a body marks as waiting for a person.
 *
 * @param content - question.md body / 質問本文
 * @returns Held ids; broken markers are ignored / 保留中の質問ID
 */
export function readHumanHoldQuestionIds(content: string): Set<string> {
  const ids = new Set<string>();
  for (const m of content.matchAll(/<!-- rapitas:human-hold (.*?) -->/g)) {
    try {
      const parsed = JSON.parse(m[1]!) as { questionIds?: unknown } | null;
      if (!Array.isArray(parsed?.questionIds)) continue;
      for (const id of parsed.questionIds) if (typeof id === 'string') ids.add(id);
    } catch {
      // A broken marker claims nothing.
    }
  }
  return ids;
}
