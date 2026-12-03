/**
 * phase-output-validator
 *
 * Validates that workflow phase artifacts (research.md, plan.md, verify.md)
 * contain the required sections so downstream phases have what they need.
 *
 * If validation fails, the orchestrator can:
 *   - mark the phase as `needs_retry` (force the same role to re-run with
 *     a stricter "you missed sections X / Y / Z" prompt), OR
 *   - escalate to a different agent (e.g. swap codex → claude-code for
 *     planning if codex produced a thin plan).
 *
 * Section requirements are intentionally moderate — we want to catch obvious
 * misses (no "設計判断の根拠" in plan.md) without rejecting cosmetic variation.
 */
import { PLAN_FILES_SECTION_HEADINGS } from './plan-declared-files';
import { findTestCountContradiction } from './verify-test-counts';
import { hasNonpassingVerifyVerdict } from './nonpassing-verify-verdict';
import { isPublicationOnlyPartial } from './publication-only-partial';
import { stripNonEvidenceRegions, collectNonpassingRows } from './verify-scan-text';
import { quoteEvidenceLine } from './verify-repeat-evidence';
import { validateSections } from './phase-output-validator-sections';
import {
  collectFailureSignals,
  hasExplicitFailureVerdictLine,
} from './phase-output-validator-failure-signals';
import { checkVerifyClaim, type MeasuredVerification } from './verify-claim';
import { isNonRequiredOnlyFailure } from './nonrequired-failure';
import {
  parseOutOfScopeCriteria,
  isDeclaredScopeReductionOnly,
} from './plan-out-of-scope-criteria';

export interface ValidationResult {
  ok: boolean;
  /** Section names that were expected but not found. / 不足セクション一覧 */
  missingSections: string[];
  /** Severity score: 0=fine, 100=unusable. / 重大度 */
  severity: number;
  /** Short message for logs / UI. / ログ用要約 */
  summary: string;
}

// NOTE: '類似機能' is the current template heading; '類似実装' is accepted for backward compatibility.
// NOTE: OR-groups absorb the heading vocabulary planners/researchers actually
// produce. Task 551: an approved 9.5KB plan that answered every critic demand
// was archived by this validator solely because it titled its sections
// 「確定仕様」/「完了の定義」 instead of the exact template words. Synonym
// tolerance here must err toward acceptance — substance is judged by the
// phase critic, not by heading spelling.
const RESEARCH_REQUIRED_SECTIONS: (string | string[])[] = [
  ['影響範囲', '影響分析', '統合点'],
  '依存',
  ['類似機能', '類似実装', '重複チェック', '既存実装'],
  'リスク',
  'テスト戦略',
];

const PLAN_REQUIRED_SECTIONS: (string | string[])[] = [
  ['設計判断の根拠', '設計判断', '設計方針', '確定仕様', '技術選定'],
  ['実装チェックリスト', 'チェックリスト'],
  // NOTE: shared with the risk router's declared-files extractor so the two
  // can never drift — a plan this validator accepts always yields a section there.
  [...PLAN_FILES_SECTION_HEADINGS],
  'リスク',
  ['完了条件', '完了の定義', '完了基準', 'definition of done'],
];

// OR-group: any of the listed headings satisfies the 検証結果サマリ requirement
const VERIFY_REQUIRED_SECTIONS: (string | string[])[] = [
  'テスト結果',
  'チェックリスト',
  ['検証結果サマリ', '検証結果', '検証サマリ', '総合評価', '実装結果検証', '検証レポート'],
];

/**
 * Patterns that NEVER appear in a legitimate workflow artifact — their presence
 * means the agent's streamed execution log / stream-json leaked into the md
 * (a "broken" file). Any single match flags pollution.
 */
const HARD_NOISE_PATTERNS: RegExp[] = [
  /\[System:\s*(?:init|thinking_tokens)\]/i,
  /\[Claude Code\]\s*(?:Starting execution|Working directory|Process PID|Timeout|Prompt:)/i,
  /^\s*\[Result:\s*\w+/im,
  /^\s*\{"type":\s*"/m, // stream-json event
  /^\s*data:\s*\{/m, // SSE frame
  /\[[0-9;]*m/, // ANSI color escape
];

/**
 * Agent-log line shapes that occasionally appear legitimately (e.g. quoted in a
 * report), so they only flag pollution in QUANTITY.
 */
const SOFT_NOISE_LINE =
  /^\s*\[(?:Tool|Tool Done|Tool Error|Command|エージェント|実行開始|継続実行|System Error|調査完了|計画作成完了|実装完了|検証完了|フェーズ完了)\b/i;

/**
 * Whether an md is "broken" by agent log / stream output leaking into it. Used
 * to stop a corrupted research/plan/verify from being accepted, auto-approved,
 * reused, or implemented against. Any HARD pattern, or enough SOFT log lines.
 *
 * @param content - md body to inspect / 検査するmd本文
 * @returns true when the file looks log-polluted / ログ混入で壊れていれば true
 */
export function looksLogPolluted(content: string | null | undefined): boolean {
  if (!content) return false;
  if (HARD_NOISE_PATTERNS.some((re) => re.test(content))) return true;
  const lines = content.split(/\r?\n/);
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return false;
  const noisy = nonEmpty.filter((l) => SOFT_NOISE_LINE.test(l)).length;
  // Many agent-log lines (absolute) or a large fraction → polluted.
  return noisy >= 6 || noisy / nonEmpty.length >= 0.2;
}

/** A polluted-file validation result (unusable; forces re-generation). */
function pollutedResult(label: string): ValidationResult {
  return {
    ok: false,
    missingSections: [],
    severity: 100,
    summary: `${label} is corrupted: agent execution log / stream output leaked into the file`,
  };
}

/**
 * Validate research.md content.
 */
export function validateResearch(content: string): ValidationResult {
  if (looksLogPolluted(content)) return pollutedResult('research.md');
  return validateSections(content, RESEARCH_REQUIRED_SECTIONS, 'research.md');
}

/**
 * Validate plan.md content. The "設計判断の根拠" section is the most
 * critical — without it, implementers will ask questions or guess.
 */
export function validatePlan(content: string): ValidationResult {
  if (looksLogPolluted(content)) return pollutedResult('plan.md');
  const result = validateSections(content, PLAN_REQUIRED_SECTIONS, 'plan.md');
  // Up-weight the criticality of "設計判断の根拠"
  if (result.missingSections.includes('設計判断の根拠')) {
    result.severity = Math.max(result.severity, 80);
    result.summary = `${result.summary} | rationale section missing — implementer will likely ask questions`;
    result.ok = false;
  }
  return result;
}

/**
 * Quote the verifier's first two non-passing rows into a rejection summary so
 * the repair loop (verify-repeat-evidence.ts) can recognise the SAME finding
 * coming back round after round, and so the implementer's feedback names the
 * row instead of a generic verdict.
 *
 * @param content - verify.md body / verify.md 本文
 * @returns ' 未達: «row» / «row»' or '' when no rows were found / 引用付き末尾
 */
function quoteNonpassingRows(content: string): string {
  const quoted = collectNonpassingRows(content).slice(0, 2).map(quoteEvidenceLine).filter(Boolean);
  return quoted.length > 0 ? ` 未達: ${quoted.join(' / ')}` : '';
}

/**
 * Validate verify.md content.
 *
 * In addition to the structural section check, look for the contradiction
 * pattern where the report says "全テスト通過 / all tests pass" but the
 * embedded test summary indicates `failed` / `exit 1` / `× N tests`. The
 * agent has been observed hallucinating a "全12テスト通過" claim while
 * the implementer's changes actually broke 10 tests (gemini-2.5-flash
 * verifier, observed in production). When that contradiction is
 * detected, return `ok=false` with severity=80 so the orchestrator's
 * existing "treat as failed when validation fails" branch fires.
 *
 * @param content - verify.md body / verify.md 本文
 * @param planContent - plan.md body; criteria it declares out of scope are not held against the report / plan.md 本文（非対象宣言の基準は不合格にしない）
 * @param measured - Job the report's `json:verify-claim` cites, looked up by the caller; ignored when the report has no claim block / 主張ブロックが引く自己検証ジョブの実測
 * @returns Validation result with contradiction details when applicable
 */
export function validateVerify(
  content: string,
  planContent?: string,
  measured?: MeasuredVerification,
): ValidationResult {
  if (looksLogPolluted(content)) return pollutedResult('verify.md');
  // A `json:verify-claim` block moves the honesty judgement from the prose to the
  // measured self-verification job (task 1542). Reports without one keep the
  // wording-based detection below (migration period). A claim backed by the job
  // frees the prose to narrate RED checks, first failures and environment limits.
  const claimVerdict = checkVerifyClaim(content, measured);
  if (claimVerdict.kind === 'rejected') {
    return { ok: false, missingSections: [], severity: 80, summary: claimVerdict.message };
  }
  // Task 1729: a failure that rests only on non-required checks has nothing to repair.
  if (claimVerdict.kind === 'failure-claim' && !isNonRequiredOnlyFailure(content, measured)) {
    return {
      ok: false,
      missingSections: [],
      severity: 90,
      summary: `verify.md claims failure and the measured job failed too; repair is required.${quoteNonpassingRows(content) || ` ${claimVerdict.evidence}`}`,
    };
  }
  // An exempted failure claim passed the success reconciliation, so the prose scans
  // below must not bounce it again on the same ❌ rows.
  const trustedClaim = claimVerdict.kind === 'accepted' || claimVerdict.kind === 'failure-claim';
  // A `⚠️ 一部失敗` explained only by push/PR/CI/merge still pending is not a
  // failed implementation: those steps run AFTER this report. 94 of 96 such
  // bounces in the week to 2026-09-20 stated the technical checks passed.
  // Likewise when the plan itself declared every remaining criterion out of scope.
  if (
    !trustedClaim &&
    hasNonpassingVerifyVerdict(content) &&
    !isPublicationOnlyPartial(content) &&
    !isDeclaredScopeReductionOnly(content, parseOutOfScopeCriteria(planContent))
  ) {
    return {
      ok: false,
      missingSections: [],
      severity: 90,
      summary:
        'verify.md explicitly reports a failed or partial overall verdict; repair is required.' +
        quoteNonpassingRows(content),
    };
  }
  const sectionResult = validateSections(content, VERIFY_REQUIRED_SECTIONS, 'verify.md');
  if (!sectionResult.ok) return sectionResult;

  // Contradiction scanning runs on the stripped text so repair-feedback quotes
  // and ```text (deliberate-RED evidence) fences cannot fake a failure signal.
  const scanText = stripNonEvidenceRegions(content);
  const countContradiction = findTestCountContradiction(scanText);
  if (countContradiction && !trustedClaim) {
    return { ok: false, missingSections: [], severity: 80, summary: countContradiction };
  }
  const { claimsAllPass, failureHits } = collectFailureSignals(scanText);

  if (!trustedClaim && claimsAllPass && failureHits.length > 0) {
    const evidence = failureHits.slice(0, 3).join(' | ');
    return {
      ok: false,
      missingSections: [],
      severity: 80,
      summary:
        `verify.md self-contradicts: claims all tests pass while body contains failure signals (${evidence}). ` +
        `Verifier likely hallucinated success — re-run with stricter test-honesty prompt.`,
    };
  }

  if (hasExplicitFailureVerdictLine(scanText) && !trustedClaim) {
    return {
      ok: false,
      missingSections: [],
      severity: 90,
      summary: 'verify.md explicitly marks the verification as failed.',
    };
  }

  return sectionResult;
}

/**
 * Whether an already-saved phase artifact is good enough to REUSE on a re-run
 * (so the phase skips regeneration). research/plan are reused unless their
 * validator flags a SERIOUS problem (severity ≥ 80 — e.g. an (almost) empty
 * file, or a plan missing its critical 設計判断の根拠 section). verify.md is
 * intentionally NOT handled here: a re-run must always re-verify the current
 * state and overwrite verify.md, so callers must never route 'verify' to this.
 *
 * @param outputFile - Phase output file type (research / plan / question). / フェーズ出力ファイル種別
 * @param content - Existing file content on disk. / ディスク上の既存内容
 * @returns true when the artifact may be reused as-is. / 再利用可能なら true
 */
export function isReusableArtifact(outputFile: string, content: string): boolean {
  if (!content.trim()) return false;
  if (outputFile === 'research') return validateResearch(content).severity < 80;
  if (outputFile === 'plan') return validatePlan(content).severity < 80;
  // question / other artifacts: reuse whenever present.
  return true;
}
