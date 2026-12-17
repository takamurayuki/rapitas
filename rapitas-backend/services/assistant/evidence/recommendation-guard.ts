/**
 * recommendation-guard
 *
 * For a shadow draft: the instruction section that makes ラピ show where a
 * departure from the recommended option comes from, and the pure function that
 * settles a draft against it. A departure with a source stays and the source is
 * recorded; one without is replaced by the recommendation and the replacement is
 * recorded. NOT responsible for calling the model or storing anything, and NOT
 * used by the real answer path (ask-rapi).
 */
import type { ParsedQuestionBlock } from '../../workflow/question-options-parser';
import type { ChoiceSelection } from './choice-format';

/** Where a reason for leaving the recommendation may come from. */
export const DEVIATION_SOURCE_KINDS = ['question', 'task', 'lesson'] as const;
export type DeviationSourceKind = (typeof DEVIATION_SOURCE_KINDS)[number];

/** Why a departure was replaced. */
export type ReplacementCause = 'source_missing' | 'invalid_kind' | 'empty_quote';

/** The source shown for a departure that was kept. */
export interface DeviationSource {
  questionId: string;
  kind: DeviationSourceKind;
  quote: string;
}

/** A departure that was replaced by the recommendation. */
export interface DeviationReplacement {
  questionId: string;
  fromKey: string;
  fromReason: string;
  toKey: string;
  cause: ReplacementCause;
}

/** Turns the departure procedure on; `facts` is the operational facts text, or null when unreadable. */
export interface ShadowGuard {
  facts: string | null;
}

/** Result of {@link settleDraftAgainstRecommendation}. */
export interface SettledDraft {
  /** Selections without the raw `source`. */
  selections: ChoiceSelection[];
  sources: DeviationSource[];
  replacements: DeviationReplacement[];
}

const FACTS_TAG = /<\s*\/?\s*operational_facts\b[^>]*>/gi;

/**
 * The instruction section for a draft that may leave the recommendation.
 *
 * @param guard - Facts text or null / 運用上の事実
 * @param block - Parsed options block / 選択肢のブロック
 * @returns Lines to append to the system prompt / 指示に足す節
 */
export function buildDeviationProcedureSection(
  guard: ShadowGuard,
  block: ParsedQuestionBlock,
): string {
  const recommended = block.questions
    .filter((q) => q.recommended && q.options.some((o) => o.key === q.recommended))
    .map(
      (q) =>
        `- ${JSON.stringify(q.id)} の推奨: ${JSON.stringify(q.recommended)}${q.recommendedReason ? `（${q.recommendedReason}）` : ''}`,
    );
  const lines = [
    '【推奨から外れる場合の手順】',
    ...(recommended.length > 0 ? ['担当は次の選択肢を推奨している。', ...recommended] : []),
    '推奨と違う選択肢を選ぶときは、その選択に "source" を付ける: "source":{"kind":"question|task|lesson","quote":"根拠にした文をそのまま引く"}',
    'kind は、質問の本文なら question、タスクの本文なら task、教訓なら lesson。',
    '推奨を退ける根拠の出どころを、質問の本文・タスクの本文・教訓のどれかの文として1つ示せないなら、推奨を選ぶ。安全そうに見えるという理由だけでは外れない。',
    '推奨と同じ選択には source を付けない。',
  ];
  if (guard.facts) {
    const facts = guard.facts.replace(FACTS_TAG, '');
    lines.push(
      '以下は運用上の事実で、選択の結果を確かめるために使う。',
      '<operational_facts>',
      facts,
      '</operational_facts>',
    );
  }
  return lines.join('\n');
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;

/** The source of a departure, or why it cannot be accepted. */
function readSource(
  raw: unknown,
): { ok: true; kind: DeviationSourceKind; quote: string } | { ok: false; cause: ReplacementCause } {
  if (!isObject(raw)) return { ok: false, cause: 'source_missing' };
  const kind = DEVIATION_SOURCE_KINDS.find((k) => k === raw.kind);
  if (!kind) return { ok: false, cause: 'invalid_kind' };
  const quote = typeof raw.quote === 'string' ? raw.quote.trim() : '';
  if (!quote) return { ok: false, cause: 'empty_quote' };
  return { ok: true, kind, quote };
}

/**
 * Settle a draft against the recommendations: a choice equal to the
 * recommendation, or on a question without a usable one, is left as it is; a
 * departure with a source is kept and the source recorded; any other departure
 * is replaced by the recommendation and the replacement recorded. Only the
 * presence and kind of a source are checked, not that the quote exists in the
 * text (decided: the quotes are kept so a made-up one can be counted later).
 *
 * @param input - Question block and the model's selections / 質問と選択
 * @returns Settled selections with the records / 確定した選択と記録
 */
export function settleDraftAgainstRecommendation(input: {
  block: ParsedQuestionBlock;
  selections: ChoiceSelection[];
}): SettledDraft {
  const sources: DeviationSource[] = [];
  const replacements: DeviationReplacement[] = [];
  const selections = input.selections.map((s): ChoiceSelection => {
    const { source, ...plain } = s;
    const q = input.block.questions.find((x) => x.id === s.questionId);
    const rec = q?.recommended ?? '';
    // A recommendation naming no option is no recommendation (same as shadow-deviation).
    const usable = Boolean(rec) && q!.options.some((o) => o.key === rec);
    if (!usable || s.selectedKey === rec) return plain;
    const read = readSource(source);
    if (read.ok) {
      sources.push({ questionId: s.questionId, kind: read.kind, quote: read.quote });
      return plain;
    }
    replacements.push({
      questionId: s.questionId,
      fromKey: s.selectedKey,
      fromReason: s.reason,
      toKey: rec,
      cause: read.cause,
    });
    return {
      ...plain,
      selectedKey: rec,
      reason: q!.recommendedReason || '推奨に置き換え（外れの根拠の出どころなし）',
    };
  });
  return { selections, sources, replacements };
}
