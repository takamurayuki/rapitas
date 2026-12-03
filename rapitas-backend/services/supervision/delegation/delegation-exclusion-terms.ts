/**
 * delegation-exclusion-terms
 *
 * The words and patterns that keep a question away from ラピ's delegated
 * answer: schema, protected paths, new dependencies, a review override, an
 * irreversible act, and an undecided policy (task 1746, decision d1). Matching
 * is broad on purpose: a hit sends the question to a person. Pure; no I/O.
 */

/** The groups of excluded subjects, also the reason codes of a hit. */
export type TermGroup =
  | 'schema'
  | 'protected_path'
  | 'new_dependency'
  | 'review_override'
  | 'irreversible'
  | 'undecided';

/** A plain substring or a pattern, both matched against NFKC-normalised lower-case text. */
type Term = string | RegExp;

const TERMS: Record<TermGroup, Term[]> = {
  schema: [
    'スキーマ',
    'schema',
    'prisma',
    'マイグレーション',
    'migration',
    '列を追加',
    'カラム',
    'column',
    'テーブル',
    'table',
    'ddl',
    'db push',
    'alter',
  ],
  // NOTE: Same names as the protected list of .claude/CLAUDE.md (TARGETS in
  // protected-plan-paths.ts, not exported). Keep the two in step.
  protected_path: [
    '保護パス',
    'protected',
    'verification/',
    'completion-gate',
    'phase-output-validator',
    'verify-self-repair',
    'phase-critic',
    '.github/workflows',
    '.husky',
    'pre-commit-check',
    'auto-fix-commit',
    'primary-guard-hook',
  ],
  new_dependency: [
    '新しい依存',
    '依存を追加',
    '依存関係',
    'ライブラリ',
    'パッケージ',
    'package.json',
    'lockfile',
    'lock ファイル',
    '導入',
    'dependency',
    'library',
    'package',
    'bun add',
    'npm install',
    'pnpm add',
  ],
  review_override: [
    'レビューの上書き',
    '差分レビュー',
    '上書きして承認',
    'override',
    'jury',
    'adversarial',
    'レビューを無視',
  ],
  irreversible: [
    '取り消せない',
    '元に戻せない',
    '削除',
    // NOTE: Not after 解 — every criteria question says 「指摘を解消する」, and
    // a plain 消す would send all of them to a person.
    /(?<!解)消す/,
    '破棄',
    '初期化',
    'リセット',
    'reset --hard',
    'force push',
    '--force',
    'drop',
    'truncate',
    'delete',
    'remove',
    'rm -rf',
    'purge',
    'wipe',
  ],
  undecided: [
    '方針が決まっていない',
    '方針未定',
    '未定',
    '要相談',
    '人の判断',
    'オペレーターの判断',
    '判断できない',
    'tbd',
  ],
};

/** Normalise like the matcher does (full-width to half-width, lower case). */
export const normalizeForTerms = (text: string) => text.normalize('NFKC').toLowerCase();

const hits = (text: string, term: Term) =>
  typeof term === 'string' ? text.includes(normalizeForTerms(term)) : term.test(text);

/**
 * The first excluded subject the text mentions, in the order of {@link TERMS}.
 *
 * @param text - Question body with every option (raw). / 質問の本文と全選択肢
 * @returns The group hit, or null when none. / 当たった分類、無ければ null
 */
export function findExcludedTerm(text: string): TermGroup | null {
  const normalized = normalizeForTerms(text);
  for (const group of Object.keys(TERMS) as TermGroup[]) {
    if (TERMS[group].some((t) => hits(normalized, t))) return group;
  }
  return null;
}
