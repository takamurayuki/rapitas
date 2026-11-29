/**
 * StatusQuestions
 *
 * The points of a waiting question.md: per question, its summary, the
 * recommended option and why, and whether an option changes a gate or needs
 * a person's work. Shared by the status answer and the reply proposal.
 *
 * Pure. Not responsible for sending an answer — the screen does that.
 */
import { parseQuestionOptionsBlock } from '../../workflow/question-options-parser';

/** A warning a choice carries. */
export type OptionWarning = 'mutatesGate' | 'requiresOperatorAction';

export interface QuestionOptionPoint {
  key: string;
  label: string;
  consequence: string;
  warnings: OptionWarning[];
}

export interface QuestionPoint {
  id: string;
  summary: string;
  options: QuestionOptionPoint[];
  /** The recommended key, or '' when the question has none. / 推奨のkey */
  recommended: string;
  recommendedReason: string;
  freeTextRequired: boolean;
}

export interface QuestionDigest {
  /** Parsed questions; empty when the file has no machine-readable block. */
  questions: QuestionPoint[];
  kind?: string;
  /** The first prose line, for a question.md without a block. / 本文の最初の行 */
  firstLine: string | null;
}

/** Words shown for each warning. */
export const WARNING_TEXT: Record<OptionWarning, string> = {
  mutatesGate: 'ゲートの条件を変えます',
  requiresOperatorAction: '人の作業が必要です',
};

/**
 * Read the points out of question.md.
 *
 * @param content - question.md body / question.md の本文
 * @returns Its questions, or the first line when it has no block / 質問の要点
 */
export function digestQuestion(content: string): QuestionDigest {
  const block = parseQuestionOptionsBlock(content);
  const firstLine =
    content
      .split('\n')
      .map((l) => l.replace(/^#+\s*/, '').trim())
      .find((l) => l.length > 0 && !l.startsWith('```')) ?? null;
  if (!block) return { questions: [], firstLine };
  return {
    kind: block.kind,
    firstLine,
    questions: block.questions.map((q) => ({
      id: q.id,
      summary: q.summary,
      recommended: q.options.some((o) => o.key === q.recommended) ? q.recommended : '',
      recommendedReason: q.recommendedReason,
      freeTextRequired: q.freeTextRequired,
      options: q.options.map((o) => ({
        key: o.key,
        label: o.label,
        consequence: o.consequence ?? '',
        warnings: [
          ...(o.mutatesGate ? (['mutatesGate'] as const) : []),
          ...(o.requiresOperatorAction ? (['requiresOperatorAction'] as const) : []),
        ],
      })),
    })),
  };
}

/**
 * The digest as lines for a status answer.
 *
 * @param digest - The parsed points / 要点
 * @returns One line per question, warnings included / 質問ごとの行
 */
export function questionLines(digest: QuestionDigest): string[] {
  if (digest.questions.length === 0) {
    return [`（選択肢のブロックがありません）${digest.firstLine ? ` ${digest.firstLine}` : ''}`];
  }
  return digest.questions.map((q) => {
    const rec = q.options.find((o) => o.key === q.recommended);
    const warnings = [...new Set(q.options.flatMap((o) => o.warnings))].map((w) => WARNING_TEXT[w]);
    const parts = [
      `${q.id}: ${q.summary}`,
      rec
        ? `推奨: ${rec.key}（${rec.label}）${q.recommendedReason ? ` — ${q.recommendedReason}` : ''}`
        : '推奨なし',
      ...(q.freeTextRequired ? ['自由入力が必要'] : []),
      ...(warnings.length > 0 ? [`注意: ${warnings.join('、')}`] : []),
    ];
    return parts.join(' / ');
  });
}
