/** Pure repair feedback formatting; no database or workflow side effects. */
import { REPAIR_SCOPE_LINE } from './repair-scope-guidance';
import { stripRepairFeedback } from './verify-scan-text';

/** Markers delimiting the appended feedback so the validator can skip it. */
export const REPAIR_FEEDBACK_START = '<!-- repair-feedback:start -->';
export const REPAIR_FEEDBACK_END = '<!-- repair-feedback:end -->';

/** Matches a whole marker-delimited repair-feedback block (for replace/strip). */
const REPAIR_FEEDBACK_BLOCK_RE =
  /<!--\s*repair-feedback:start\s*-->[\s\S]*?<!--\s*repair-feedback:end\s*-->/gi;

/**
 * Sanitize numeric failure tallies (e.g. "1 failed | Tests 3 failed") out of a
 * validator reason before it is appended to verify.md — the next validateVerify
 * pass would otherwise re-detect those counts and make the self-contradiction
 * PERMANENT (task 494's loop).
 *
 * @param reason - Raw validator summary. / バリデータの生の要約
 * @returns Reason with count phrases replaced by a neutral marker. / 数値集計を除去した要約
 */
export function sanitizeRepairReason(reason: string): string {
  return (
    reason
      // ja count phrases first (they may embed digits the en pattern misses)
      .replace(/失敗\s*(?:した)?テスト\s*(?:数|件数)?\s*[:：]?\s*\d+/g, 'テスト失敗あり')
      .replace(/テスト[^。\n]{0,20}?\d+\s*(?:件|個)\s*(?:が)?\s*失敗/g, 'テスト失敗あり')
      .replace(
        /(?:❌|失敗|不合格|不適合|fail(?:ed|ure)?)\s*[:：]?\s*[×x]\s*\d+/gi,
        'テスト失敗あり',
      )
      .replace(/(?:tests?\s+)?\d+\s+failed/gi, 'テスト失敗あり')
  );
}

/** File:line token for a test file, e.g. "services/foo.test.ts:42". */
const FAILURE_LOCATION_RE = /([\w./\\-]+\.(?:test|spec)\.tsx?):(\d+)/;

/** Markers a runner prints for a failing test (bun, vitest, TAP, node:test). */
const FAIL_MARK =
  /\(fail\)|\bnot ok\b|[✗✘×❌]|\bFAIL(?:ED)?\b|\bfailed\b|\berror\b|AssertionError/i;
/** Markers a runner prints for a passing test. */
const PASS_MARK = /[✓✔✅]|\(pass\)|^\s*ok\s+\d|\bPASS\b/;

/** True when the text reports a failure; "0 fail" tallies do not count. */
function reportsFailure(text: string): boolean {
  return FAIL_MARK.test(text.replace(/\b0\s+(?:fail(?:ed|ures?)?|errors?)\b/gi, ''));
}

/**
 * Whether the location on line `i` belongs to a failing test. Passing lines and
 * lines with no failure evidence (own line, preceding line, or the lines
 * following it up to the next location) are not failures.
 */
function isFailingLocation(lines: string[], i: number): boolean {
  // A pass marker is authoritative: a passing test may have 'error' or 'failed' in its name.
  if (PASS_MARK.test(lines[i])) return false;
  if (reportsFailure(lines[i])) return true;
  if (i > 0 && !FAILURE_LOCATION_RE.test(lines[i - 1]) && reportsFailure(lines[i - 1])) return true;
  for (const l of lines.slice(i + 1, i + 3)) {
    if (FAILURE_LOCATION_RE.test(l)) break;
    if (reportsFailure(l)) return true;
  }
  return false;
}

/** Explicit wording for a deliberate RED; a bare 「対照」 also names real control tests. */
const RED_MARK = [
  String.raw`意図的\s*(?:な\s*)?RED`,
  String.raw`意図的\s*な\s*失敗`,
  String.raw`意図的に[^。、，．,.!?！？]{0,20}?(?:RED|失敗させ)`,
  String.raw`RED\s*対照`,
  String.raw`対照\s*RED`,
  String.raw`intentional\s+RED`,
  String.raw`intentionally\s+fail`,
].join('|');
const RED_MARK_RE = new RegExp(RED_MARK, 'i');
const NEGATION_PREFIX = String.raw`(?:非|不|\bnot\s+|\bnon-)\s*`;
const NEGATION_SUFFIX = String.raw`\s*(?:は\s*)?(?:ではない|ではなく|でない|以外|なし|未実施)`;
const NEGATED_RED_MARK_RE = new RegExp(
  `${NEGATION_PREFIX}(?:${RED_MARK})|(?:${RED_MARK})${NEGATION_SUFFIX}`,
  'gi',
);
const FENCE_RE = /^\s*(\`{3,}|~{3,})/;
const HEADING_RE = /^\s{0,3}#{1,6}\s/;
const TABLE_ROW_RE = /^\s*\|/;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s/;

/** Maps each fence-opening line to its closing line (the last line when unclosed). */
function findFences(lines: string[]): Map<number, number> {
  const fences = new Map<number, number>();
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE_RE.exec(lines[i])?.[1];
    if (!open) continue;
    let end = i + 1;
    while (end < lines.length - 1) {
      const close = lines[end].trim();
      if (close.startsWith(open) && close === close[0].repeat(close.length)) break;
      end++;
    }
    fences.set(i, Math.min(end, lines.length - 1));
    i = end;
  }
  return fences;
}

/** Index of the last line belonging to the marked line \`i\`. */
function intentionalRedEnd(lines: string[], i: number, fences: Map<number, number>): number {
  const line = lines[i];
  if (HEADING_RE.test(line)) {
    for (let j = i + 1; j < lines.length; j++) {
      // A '#' inside a fence is log output, not a heading.
      j = fences.get(j) ?? j;
      if (HEADING_RE.test(lines[j])) return j - 1;
    }
    return lines.length - 1;
  }
  if (TABLE_ROW_RE.test(line)) return i;
  let end = i;
  if (LIST_ITEM_RE.test(line)) {
    const indent = line.search(/\S/);
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      if (lines[j].search(/\S/) <= indent) break;
      j = fences.get(j) ?? j;
      end = j;
    }
    return end;
  }
  if (!/[:：][*_\s]*$/.test(line)) return i;
  const start = lines[i + 1]?.trim() ? i + 1 : i + 2;
  const fenceEnd = fences.get(start);
  if (fenceEnd !== undefined) return fenceEnd;
  for (let j = start; j < lines.length; j++) {
    const next = lines[j];
    if (!next.trim() || fences.has(j) || HEADING_RE.test(next) || TABLE_ROW_RE.test(next)) break;
    end = j;
  }
  return end;
}

/**
 * Blanks the lines a report explicitly presents as a deliberate RED (task 2018),
 * so their locations are not handed back as failures. Blanked rather than removed
 * to keep line adjacency; markers inside fences are log output and are ignored.
 */
function maskIntentionalRed(lines: string[]): string[] {
  const fences = findFences(lines);
  const masked = [...lines];
  for (let i = 0; i < lines.length; i++) {
    const fenceEnd = fences.get(i);
    if (fenceEnd !== undefined) {
      i = fenceEnd;
      continue;
    }
    if (!RED_MARK_RE.test(lines[i].replace(NEGATED_RED_MARK_RE, ''))) continue;
    const end = intentionalRedEnd(lines, i, fences);
    masked.fill('', i, end + 1);
    i = end;
  }
  return masked;
}

/**
 * Up to 3 distinct failing-test file:line pointers extracted from verify.md,
 * paired with detail text pulled from trailing/FOLLOWING lines (task 727) —
 * runners typically emit "FAIL foo.test.ts:42\n  should X\n  Error: Y", so
 * re-quoting only the match line would drop the test name / error message.
 */
function extractFailureDetails(text: string): { shown: string[]; more: number } {
  const seen = new Set<string>();
  const shown: string[] = [];
  let more = 0;
  // The previous round's block quotes locations next to "Failed", which would re-extract them.
  const lines = maskIntentionalRed(stripRepairFeedback(text).split(/\r?\n/));
  for (let i = 0; i < lines.length; i++) {
    const m = FAILURE_LOCATION_RE.exec(lines[i]);
    if (!m || seen.has(`${m[1]}:${m[2]}`) || !isFailingLocation(lines, i)) continue;
    seen.add(`${m[1]}:${m[2]}`);
    const trailing = lines[i].slice((m.index ?? 0) + m[0].length).trim();
    const following = lines
      .slice(i + 1, i + 3)
      .filter((l, k, arr) => !arr.slice(0, k + 1).some((x) => FAILURE_LOCATION_RE.test(x)))
      .map((l) => l.trim())
      .filter(Boolean)
      .join(' ');
    const ctx = sanitizeRepairReason([trailing, following].filter(Boolean).join(' ')).slice(0, 100);
    if (shown.length < 3) shown.push(`Failed test: ${m[1]}:${m[2]} — ${ctx}`);
    else more += 1;
  }
  return { shown, more };
}

/**
 * Build the marker-wrapped feedback block appended to verify.md. One short
 * paragraph — never the full rejected file nor a long quote, both of which
 * re-fed the failure counts into the next validation cycle. With verifyContent,
 * also lists up to 3 concrete failing-test pointers (task 727).
 *
 * @param reason - Validator summary (will be sanitized). / バリデータ要約（内部で無害化）
 * @param attempt - 1-based repair attempt. / 試行回数
 * @param verifyContent - Rejected verify.md body, for failure-location extraction. / 却下されたverify.md本文（抽出用）
 * @returns The block including start/end markers. / マーカー付きブロック
 */
export function buildRepairFeedbackBlock(
  reason: string,
  attempt: number,
  verifyContent?: string,
): string {
  const { shown, more } = verifyContent
    ? extractFailureDetails(verifyContent)
    : { shown: [], more: 0 };
  return [
    REPAIR_FEEDBACK_START,
    `# 検証フェーズからの差し戻し（自己修復 ${attempt} 回目）`,
    '',
    `直前の検証 (verify.md) が不合格でした。判定要約: ${sanitizeRepairReason(reason)}`,
    ...(shown.length ? ['', ...shown, ...(more > 0 ? [`...他 ${more} 件`] : [])] : []),
    '',
    '上の verify.md 本文に記載された失敗（失敗テスト・型/lint エラー・未達の受け入れ基準）を確認し、以下を厳守して **実装を修正** してください:',
    '- 失敗を実際に解消する。「成功した」と書くだけ・テスト結果を偽るのは禁止。テストを実際に通すこと。',
    // NOTE: Was a blanket 「plan.md 記載外は変更しない」, contradicting CLAUDE.md; see repair-scope-guidance.
    REPAIR_SCOPE_LINE,
    '- plan.md 記載外のファイルに原因があっても、元の要件・受け入れ基準・停止/完了の不変条件・必須完了ゲートに関わる失敗は未達のまま扱う。懸念起票だけで免除したり、判定を成功へ書き換えたりしてはならない。計画の修正が必要なら理由と再現証拠を報告し、正規の再計画または保留へ進める。',
    '- 元の要件と無関係な既存失敗は POST /concerns に起票し、無関係と判断した根拠を verify.md に残す。ただし、必須チェックや完了ゲートの成功を代替するものではない。',
    ...(shown.length > 0
      ? [
          '- 上記の失敗テストについて、表面的な数値・出力の帳尻合わせではなく、**なぜ失敗したか（根本原因）**を1〜2行で特定し、verify.md に「## 根本原因」セクションとして記録すること。',
        ]
      : []),
    REPAIR_FEEDBACK_END,
  ].join('\n');
}

/**
 * Merge a feedback block into the current verify.md: any PREVIOUS feedback
 * block is replaced (not stacked), keeping the file bounded across attempts.
 *
 * @param prior - Current verify.md content. / 現在のverify.md
 * @param block - New marker-wrapped block. / 新しいブロック
 * @returns Merged content. / マージ後の内容
 */
export function mergeRepairFeedback(prior: string, block: string): string {
  const base = prior.replace(REPAIR_FEEDBACK_BLOCK_RE, '').trim();
  return base ? `${base}\n\n---\n\n${block}` : block;
}
