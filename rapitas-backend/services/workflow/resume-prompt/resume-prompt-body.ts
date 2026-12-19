/**
 * Resume Prompt Body
 *
 * Hashes prompt parts and builds the short body for a resumed CLI session from
 * the parts that must be re-sent. Pure; reading and writing the hashes is
 * resume-prompt-select.ts.
 */
import { createHash } from 'crypto';
import type { FileDiffRecord } from '../../agents/orchestrator/git-operations/core/diff-structured';
import type { PromptSection } from './prompt-sections';

/** Roles that can be sent a short body. */
export type ResumeRole = 'implementer' | 'verifier';

/**
 * Content digest of every part.
 *
 * @param sections - Split prompt parts / 切り分けた部分
 * @returns Part name to SHA-256 hex / 部分名と要約値
 */
export function hashSections(sections: readonly PromptSection[]): Record<string, string> {
  return Object.fromEntries(
    sections.map((s) => [s.key, createHash('sha256').update(s.text, 'utf8').digest('hex')]),
  );
}

const TEXTS = {
  ja: {
    title: '# 再開（前回からの差分）',
    keep: '前回の指示はそのまま有効です。以下に同じ節がある場合は、今回の内容が前回の内容を置き換えます。',
    work: 'このラウンドの作業を行い、前回の指示にある保存 API の呼び出しや完了前の手順まで終えてください。',
    verifier:
      '前回の diff と実測は判定に使わないでください。変更内容は `git diff` で読み直してください。',
    removed: '## 今回は存在しない節（前の内容は無効）',
  },
  en: {
    title: '# Resume (changes since the previous run)',
    keep: 'The previous instructions still apply. Where a section appears below, this content replaces the earlier one.',
    work: 'Do the work of this round, through to the save API call and pre-completion steps the previous instructions describe.',
    verifier:
      'Do not judge from the previous diff or measurement. Re-read the changes with `git diff`.',
    removed: '## Sections no longer present (the earlier content is void)',
  },
} as const;

/** Names a reader recognises; other parts are listed by their key. */
const LABELS: Record<string, string> = {
  question: 'question.md',
  plan: 'plan.md',
  research: 'research.md',
  verifyFeedback: 'verify.md',
};

/**
 * The short body: always-sent parts, substitutes, changed parts and the names of
 * parts that disappeared.
 *
 * @param params - Current parts, previously sent digests, role and language / 今回の部分と前回の要約値
 * @returns The body to send into the resumed session / 再開したセッションへ送る本文
 */
export function buildResumeBody(params: {
  sections: readonly PromptSection[];
  previous: Record<string, string>;
  role: ResumeRole;
  language: 'ja' | 'en';
}): string {
  const { sections, previous, role, language } = params;
  const t = TEXTS[language];
  const current = hashSections(sections);
  const intro = [t.title, t.keep, t.work, ...(role === 'verifier' ? [t.verifier] : [])];

  const always = sections.filter((s) => s.policy === 'always').map((s) => s.text);
  const substitutes = sections.filter((s) => s.policy === 'replace').map((s) => s.substitute ?? '');
  const changed = sections
    .filter((s) => s.policy === 'on_change' && previous[s.key] !== current[s.key])
    .map((s) => s.text);
  const gone = Object.keys(previous).filter((key) => !(key in current));
  const removed = gone.length
    ? `${t.removed}\n${gone.map((key) => `- ${LABELS[key] ?? key}`).join('\n')}`
    : '';

  return [intro.join('\n'), ...always, ...substitutes, ...changed, removed]
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Changed-file list plus re-read instructions.
 *
 * @param records - Per-file diff records of this run / 今回の差分
 * @param baseBranch - Branch the worktree was cut from, when known / 分岐元ブランチ
 * @param language - Output language / 出力言語
 * @param options - `withLineCounts` appends `(+a/-d)` to each file / 各ファイルに行数を付けるか
 * @returns The replacement section / diff の代わりに送る節
 */
export function buildDiffSubstitute(
  records: readonly FileDiffRecord[],
  baseBranch: string | null | undefined,
  language: 'ja' | 'en',
  options?: { withLineCounts?: boolean },
): string {
  const counts = (r: FileDiffRecord) =>
    options?.withLineCounts ? ` (+${r.additions}/-${r.deletions})` : '';
  const files = records.map((r) => `${r.status}\t${r.filename}${counts(r)}`).join('\n');
  const mergeBase = baseBranch ? `\`git merge-base HEAD origin/${baseBranch}\`` : null;
  if (language === 'ja') {
    const how = mergeBase
      ? `${mergeBase} で得た SHA に対して \`git diff <SHA>\` を実行してください`
      : '分岐元に対して `git diff` を実行してください';
    return `## 今回の変更ファイル（diff 本文は省略）\n${files}\n\n${how}。未追跡のファイルは \`git status\` で確かめて読んでください。`;
  }
  const how = mergeBase
    ? `Run ${mergeBase} and then \`git diff <SHA>\` against that commit`
    : 'Run `git diff` against the branch point';
  return `## Files changed now (diff body omitted)\n${files}\n\n${how}. Use \`git status\` to find and read untracked files.`;
}
