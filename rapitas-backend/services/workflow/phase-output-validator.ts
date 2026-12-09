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
import {
  VERIFY_REQUIRED_SECTIONS,
  quoteNonpassingRows,
  validateSections,
} from './phase-output-validator-sections';
import { checkVerifyClaim, type MeasuredVerification } from './verify-claim';
import { CLAIM_MISSING_REASON, describeMalformedClaim } from './verify-claim-unreadable';
import { isNonRequiredOnlyFailure } from './nonrequired-failure';
import { detectInfrastructureHold } from './verify-infrastructure-hold';

export interface ValidationResult {
  ok: boolean;
  /** Section names that were expected but not found. / 不足セクション一覧 */
  missingSections: string[];
  /** Severity score: 0=fine, 100=unusable. / 重大度 */
  severity: number;
  /** Short message for logs / UI. / ログ用要約 */
  summary: string;
  /** Set when a rejection must be held, not repaired (task 1890). / 差し戻さず保留する印 */
  infrastructureHold?: { checks: string[] };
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
 * Validate verify.md content.
 *
 * The verdict comes from the `json:verify-claim` block reconciled with the
 * measured self-verification job (tasks 1542, 1799). A report without a
 * readable block is rejected; the wording of a claimed report is not judged.
 *
 * @param content - verify.md body / verify.md 本文
 * @param _planContent - plan.md body; unused since the wording verdict moved out, kept for the callers' signature / 未使用（呼び出し側の形を保つ）
 * @param measured - Job the report's `json:verify-claim` cites, looked up by the caller / 主張ブロックが引く自己検証ジョブの実測
 * @returns Validation result / 判定結果
 */
export function validateVerify(
  content: string,
  _planContent?: string,
  measured?: MeasuredVerification,
): ValidationResult {
  if (looksLogPolluted(content)) return pollutedResult('verify.md');
  // NOTE: the claim is required since task 1799, so no wording scan runs here. The
  // old scans live in phase-output-validator-legacy-prose.ts for the zero-diff path.
  // A claim backed by the job frees the prose to narrate RED checks and first failures.
  const claimVerdict = checkVerifyClaim(content, measured);
  if (claimVerdict.kind === 'none') {
    return { ok: false, missingSections: [], severity: 80, summary: CLAIM_MISSING_REASON };
  }
  // Task 1890: an unreadable passed count leaves the implementer nothing to repair.
  const hold =
    claimVerdict.kind === 'accepted' ? null : detectInfrastructureHold(content, measured);
  if (hold) {
    return {
      ok: false,
      missingSections: [],
      severity: 80,
      summary: hold.reason,
      infrastructureHold: { checks: hold.checks },
    };
  }
  if (claimVerdict.kind === 'rejected') {
    const summary =
      claimVerdict.code === 'claim-malformed'
        ? describeMalformedClaim(claimVerdict.message)
        : claimVerdict.message;
    return { ok: false, missingSections: [], severity: 80, summary };
  }
  // Task 1729: a failure that rests only on non-required checks has nothing to repair.
  if (claimVerdict.kind === 'failure-claim' && !isNonRequiredOnlyFailure(content, measured)) {
    // Task 1890: the reason states what was measured; the `verify.md claims failure`
    // prefix is what the weekly bounce report groups by.
    const measuredAs =
      measured?.job?.ok === true
        ? 'although the measured job passed'
        : 'and the measured job failed too';
    return {
      ok: false,
      missingSections: [],
      severity: 90,
      summary: `verify.md claims failure ${measuredAs}; repair is required.${quoteNonpassingRows(content) || ` ${claimVerdict.evidence}`}`,
    };
  }
  return validateSections(content, VERIFY_REQUIRED_SECTIONS, 'verify.md');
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
