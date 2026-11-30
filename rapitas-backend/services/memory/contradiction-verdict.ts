/**
 * ContradictionVerdict
 *
 * Pure helpers for the contradiction LLM exchange: prompt construction,
 * structured response parsing, and the "explanation denies it" predicate.
 * Performs no I/O.
 */

/**
 * Minimum trimmed length of an extracted claim to be considered a usable
 * contradiction statement. Heading-only outputs (e.g. `**主な矛盾点：**`) fall
 * below this and are deferred rather than auto-conflicting two entries.
 */
const MIN_CLAIM_LENGTH = 20;

// NOTE: Limited to these two phrases by operator decision — widening the list
// risks dropping real contradictions.
export const NEGATION_PHRASES = ['矛盾がない', '矛盾しない'] as const;

/**
 * Whether an explanation says there is no contradiction. Plain substring match,
 * so a double negative such as 「矛盾しないとは言えない」 also counts as denial.
 *
 * @param text - Verdict explanation or stored description. / 説明文
 * @returns True when a negation phrase is present. / 否定語を含めば true
 */
export function deniesContradiction(text: string): boolean {
  return NEGATION_PHRASES.some((phrase) => text.includes(phrase));
}

/** Structured contradiction claims extracted from the LLM response. */
export interface ContradictionClaims {
  claimA: string;
  claimB: string;
  citationA: string;
  citationB: string;
  asOfA: string;
  asOfB: string;
  codeVersionA: string;
  codeVersionB: string;
  confidence: number;
}

/** All structured field labels, used as non-greedy lookahead stops. */
const CLAIM_FIELD_LABELS =
  '対立命題[AB]|引用箇所[AB]|適用時点[AB]|コード版[AB]|確信度|種類|説明|判定';

/**
 * Extract a single labelled field's value, spanning multiple lines up to the
 * next known field label (or end of text). Returns '' when the label is absent.
 *
 * @param text - Full LLM response text. / LLM応答全文
 * @param label - Field label without the trailing colon (e.g. `対立命題A`). / フィールド名
 * @returns Trimmed field value, or '' if not present. / 抽出値（無ければ空文字）
 */
export function extractField(text: string, label: string): string {
  // Non-greedy capture stops at the next labelled line so multi-line values are
  // preserved without swallowing the following field.
  const re = new RegExp(
    `${label}\\s*[:：]\\s*([\\s\\S]*?)(?=\\n\\s*(?:${CLAIM_FIELD_LABELS})\\s*[:：]|$)`,
  );
  const m = text.match(re);
  return m ? m[1]!.trim() : '';
}

/**
 * Parse the structured contradiction fields out of an LLM response. Returns
 * `null` when the model did not follow the structured format at all (neither
 * `対立命題A` nor `対立命題B` present) — the caller then treats it as the
 * "insufficient information" safe path (defer, do not conflict).
 *
 * @param responseText - Raw LLM response. / LLM応答
 * @returns Parsed claims, or null when unstructured. / 構造化抽出結果
 */
export function parseContradictionClaims(responseText: string): ContradictionClaims | null {
  const claimA = extractField(responseText, '対立命題A');
  const claimB = extractField(responseText, '対立命題B');
  // No claim labels at all → the model returned free-form / heading-only text.
  // Signal the fallback path rather than fabricating empty claims.
  if (!claimA && !claimB) return null;
  const confRaw = extractField(responseText, '確信度');
  const parsedConf = parseFloat(confRaw);
  const confidence = Number.isFinite(parsedConf) ? Math.min(1, Math.max(0, parsedConf)) : 0;
  return {
    claimA,
    claimB,
    citationA: extractField(responseText, '引用箇所A'),
    citationB: extractField(responseText, '引用箇所B'),
    asOfA: extractField(responseText, '適用時点A'),
    asOfB: extractField(responseText, '適用時点B'),
    codeVersionA: extractField(responseText, 'コード版A'),
    codeVersionB: extractField(responseText, 'コード版B'),
    confidence,
  };
}

/**
 * Whether both claims are concrete enough to record a contradiction.
 *
 * @param claims - Parsed claims, or null. / 構造化抽出結果
 * @returns True when both claims reach the minimum length. / 両命題が最小長以上なら true
 */
export function hasUsableClaims(claims: ContradictionClaims | null): claims is ContradictionClaims {
  return (
    claims !== null &&
    claims.claimA.trim().length >= MIN_CLAIM_LENGTH &&
    claims.claimB.trim().length >= MIN_CLAIM_LENGTH
  );
}

/** Entry fields the prompt quotes. */
interface PromptEntry {
  title: string;
  content: string;
}

/**
 * Build the LLM prompt asking whether two entries contradict each other.
 *
 * @param a - Entry presented as A. / エントリA
 * @param b - Entry presented as B. / エントリB
 * @returns Prompt text. / プロンプト本文
 */
export function buildContradictionPrompt(a: PromptEntry, b: PromptEntry): string {
  return `以下の2つの知識エントリに矛盾がないか判定してください。同一の対象・同一の時点について論理的に両立しない場合のみ矛盾と判定してください（適用時点や対象が異なるだけの場合は矛盾ではありません）。

エントリA:
タイトル: ${a.title}
内容: ${a.content}

エントリB:
タイトル: ${b.title}
内容: ${b.content}

矛盾がある場合は以下の形式で回答（対立命題A/Bは必ず1文以上の具体的な命題で記述すること。見出しや箇条書き記号のみは不可）:
判定: CONTRADICTION
種類: [factual/procedural/preference]
対立命題A: [エントリAが主張する具体的な命題]
対立命題B: [エントリBが主張する、Aと両立しない具体的な命題]
引用箇所A: [エントリAの根拠（ファイルパス/URL/該当記述など、無ければ「なし」）]
引用箇所B: [エントリBの根拠（無ければ「なし」）]
適用時点A: [エントリAが前提とする時点・状況（無ければ「なし」）]
適用時点B: [エントリBが前提とする時点・状況（無ければ「なし」）]
コード版A: [エントリAが対象とするコード版（無ければ「なし」）]
コード版B: [エントリBが対象とするコード版（無ければ「なし」）]
確信度: [0.0〜1.0の数値。両者が同一対象・同一時点で本当に論理矛盾している確信度]
説明: [矛盾の要約]

矛盾がない場合:
判定: NO_CONTRADICTION`;
}
