/** Strict boundary for an independent judge; never treats malformed output as approval. */
import {
  replanSnapshotDigest,
  replanRequirementSources,
  type ReplanRequirementSource,
  validateReplanEvidence,
  type ReplanEvidence,
  type ReplanSnapshot,
} from './requirement-replan-evidence';

export type ReplanVerdict =
  | { kind: 'mismatch'; evidence: ReplanEvidence; reason: string }
  | { kind: 'no_mismatch'; reason: string }
  | { kind: 'unknown'; reason: string };

/** Resolve a bounded inclusive zero-based line range without changing source text. */
function sourceLines(text: string, range: unknown): string | null {
  if (!Array.isArray(range) || range.length !== 2) return null;
  const [start, end] = range;
  const lines = text.split('\n');
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    end >= lines.length ||
    end - start >= 20
  )
    return null;
  const quote = lines.slice(start, end + 1).join('\n');
  return quote.trim() ? quote : null;
}

/**
 * Fold only letter case, surrounding space and full/half-width forms, for comparison.
 *
 * @param text - Raw value from the judge / 判定役が返した値
 * @returns Comparison key, never stored / 比較専用のキー(保存しない)
 */
function comparisonKey(text: string): string {
  // NOTE: No NFKC at all, not even on width-form runs: NFKC keeps decomposing the width target
  // (U+FFE3 -> U+00AF -> SPACE + U+0304), so `￣` would not equal `¯`, and whole-string NFKC
  // also equates `10²` with `102`. Only the one-step width mapping is applied; the canonical NFC
  // then composes a kana with a voiced mark from half-width input (`カﾞ` -> `ガ`).
  const composed = Array.from(text, foldWidth).join('').normalize('NFC');
  return foldCase(composed).trim();
}

/**
 * 実行環境の小文字化を比較用の文字列全体に適用する。
 *
 * @param value - 幅変換と NFC を適用した文字列
 * @returns 小文字化した比較値
 */
function foldCase(value: string): string {
  return value.toLowerCase();
}

/**
 * Map one character through its Unicode <wide>/<narrow> decomposition, and nothing further.
 *
 * @param char - One code point / 1文字
 * @returns The narrow/standard form, or the character itself / 幅の対応先、なければそのまま
 */
function foldWidth(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  // U+FF01-U+FF5E are FULLWIDTH ASCII, a fixed offset from U+0021-U+007E.
  if (code >= 0xff01 && code <= 0xff5e) return String.fromCodePoint(code - 0xfee0);
  return WIDTH_FORMS.get(code) ?? char;
}

// NOTE: Every <wide>/<narrow> decomposition in Unicode 17.0.0 UnicodeData.txt outside
// U+FF01-U+FF5E, as `source:target` hex (each target is a single code point). Do not derive this
// from NFKC; that would decompose the targets again.
// https://www.unicode.org/Public/17.0.0/ucd/UnicodeData.txt
const WIDTH_FORMS: ReadonlyMap<number, string> = new Map(
  (
    '3000:0020 FF5F:2985 FF60:2986 FF61:3002 FF62:300C FF63:300D FF64:3001 FF65:30FB FF66:30F2 ' +
    'FF67:30A1 FF68:30A3 FF69:30A5 FF6A:30A7 FF6B:30A9 FF6C:30E3 FF6D:30E5 FF6E:30E7 FF6F:30C3 ' +
    'FF70:30FC FF71:30A2 FF72:30A4 FF73:30A6 FF74:30A8 FF75:30AA FF76:30AB FF77:30AD FF78:30AF ' +
    'FF79:30B1 FF7A:30B3 FF7B:30B5 FF7C:30B7 FF7D:30B9 FF7E:30BB FF7F:30BD FF80:30BF FF81:30C1 ' +
    'FF82:30C4 FF83:30C6 FF84:30C8 FF85:30CA FF86:30CB FF87:30CC FF88:30CD FF89:30CE FF8A:30CF ' +
    'FF8B:30D2 FF8C:30D5 FF8D:30D8 FF8E:30DB FF8F:30DE FF90:30DF FF91:30E0 FF92:30E1 FF93:30E2 ' +
    'FF94:30E4 FF95:30E6 FF96:30E8 FF97:30E9 FF98:30EA FF99:30EB FF9A:30EC FF9B:30ED FF9C:30EF ' +
    'FF9D:30F3 FF9E:3099 FF9F:309A FFA0:3164 FFA1:3131 FFA2:3132 FFA3:3133 FFA4:3134 FFA5:3135 ' +
    'FFA6:3136 FFA7:3137 FFA8:3138 FFA9:3139 FFAA:313A FFAB:313B FFAC:313C FFAD:313D FFAE:313E ' +
    'FFAF:313F FFB0:3140 FFB1:3141 FFB2:3142 FFB3:3143 FFB4:3144 FFB5:3145 FFB6:3146 FFB7:3147 ' +
    'FFB8:3148 FFB9:3149 FFBA:314A FFBB:314B FFBC:314C FFBD:314D FFBE:314E FFC2:314F FFC3:3150 ' +
    'FFC4:3151 FFC5:3152 FFC6:3153 FFC7:3154 FFCA:3155 FFCB:3156 FFCC:3157 FFCD:3158 FFCE:3159 ' +
    'FFCF:315A FFD2:315B FFD3:315C FFD4:315D FFD5:315E FFD6:315F FFD7:3160 FFDA:3161 FFDB:3162 ' +
    'FFDC:3163 FFE0:00A2 FFE1:00A3 FFE2:00AC FFE3:00AF FFE4:00A6 FFE5:00A5 FFE6:20A9 FFE8:2502 ' +
    'FFE9:2190 FFEA:2191 FFEB:2192 FFEC:2193 FFED:25A0 FFEE:25CB'
  )
    .split(' ')
    .map((pair) => {
      const [from, to] = pair.split(':').map((hex) => parseInt(hex, 16));
      return [from, String.fromCodePoint(to)] as const;
    }),
);

/** Spellings of a failed measurement, as `comparisonKey` output. */
const FAILED_RESULTS = new Set(['failed', 'fail', '失敗']);

/**
 * Check the judge's own structured fields for a concrete unmet requirement.
 * Never reads `reason`: words in free text must not open or close the hold.
 *
 * @param row - Parsed judge response / 判定役の応答
 * @returns The expected/observed pair, or the code naming the contradiction / 期待値と実測値、または食い違いのコード
 */
function readUnmetMeasurement(
  row: Record<string, unknown>,
): { expected: string; observed: string } | { conflict: string } {
  // Type check first: String() coercion would accept `['failed']`.
  if (
    typeof row.measuredResult !== 'string' ||
    !FAILED_RESULTS.has(comparisonKey(row.measuredResult))
  )
    return { conflict: 'measured_result_not_failed' };
  const expected = typeof row.expected === 'string' ? row.expected.trim() : '';
  if (!expected) return { conflict: 'missing_expected' };
  const observed = typeof row.observed === 'string' ? row.observed.trim() : '';
  if (!observed) return { conflict: 'missing_observed' };
  if (comparisonKey(observed) === comparisonKey(expected))
    return { conflict: 'observed_equals_expected' };
  return { expected, observed };
}

/** Parse only a complete JSON response and ground any claimed mismatch locally. */
export function parseReplanVerdict(content: string, snapshot: ReplanSnapshot): ReplanVerdict {
  let value: unknown;
  try {
    // Accept one whole JSON code fence, never extract a convenient object from prose.
    const trimmed = content.trim();
    const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
    value = JSON.parse(fence ? fence[1] : trimmed);
  } catch {
    return { kind: 'unknown', reason: 'invalid_json' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'unknown', reason: 'invalid_verdict' };
  }
  const row = value as Record<string, unknown>;
  if (typeof row.reason !== 'string' || !row.reason.trim()) {
    return { kind: 'unknown', reason: 'missing_reason' };
  }
  if (row.kind === 'unknown' || row.kind === 'no_mismatch') {
    return { kind: row.kind, reason: row.reason };
  }
  if (
    row.kind !== 'mismatch' ||
    row.requirementUnmet !== true ||
    row.planPreventsRequirement !== true ||
    row.preservesRequirements !== true ||
    row.requiresOverridingUserConstraint !== false ||
    typeof row.criterionIndex !== 'number'
  ) {
    return { kind: 'unknown', reason: 'incomplete_mismatch_verdict' };
  }
  const criterionSource = row.criterionSource ?? 'acceptanceCriteria';
  if (
    typeof criterionSource !== 'string' ||
    !['acceptanceCriteria', 'description', 'goals', 'constraints', 'title'].includes(
      criterionSource,
    )
  )
    return { kind: 'unknown', reason: 'invalid_requirement_source' };
  if (criterionSource !== 'acceptanceCriteria' && row.requirementIsRequestedOutcome !== true)
    return { kind: 'unknown', reason: 'unconfirmed_requirement_intent' };
  const criteria = replanRequirementSources(snapshot)[criterionSource as ReplanRequirementSource];
  const usesLines = 'planLines' in row || 'failureLines' in row;
  const criterion = usesLines ? criteria[row.criterionIndex] : row.criterion;
  const planQuote = usesLines ? sourceLines(snapshot.plan, row.planLines) : row.planQuote;
  const failureQuote = usesLines
    ? sourceLines(snapshot.verify, row.failureLines)
    : row.failureQuote;
  if (
    typeof criterion !== 'string' ||
    typeof planQuote !== 'string' ||
    typeof failureQuote !== 'string'
  ) {
    return { kind: 'unknown', reason: 'invalid_evidence_reference' };
  }
  const evidence: ReplanEvidence = {
    snapshotDigest: replanSnapshotDigest(snapshot),
    ...(criterionSource === 'acceptanceCriteria'
      ? {}
      : { criterionSource: criterionSource as ReplanRequirementSource }),
    criterionIndex: row.criterionIndex,
    criterion,
    planQuote,
    failureQuote,
  };
  const invalid = validateReplanEvidence(snapshot, evidence);
  if (invalid) return { kind: 'unknown', reason: invalid };
  // Checked last so every earlier `unknown` keeps its existing code. `unknown`
  // takes the service's continue path, which records this reason on the verify
  // transition instead of holding the task.
  const measured = readUnmetMeasurement(row);
  if ('conflict' in measured) {
    return {
      kind: 'unknown',
      reason: `verdict_reason_conflict:${measured.conflict}: ${row.reason}`,
    };
  }
  return { kind: 'mismatch', evidence: { ...evidence, ...measured }, reason: row.reason };
}
