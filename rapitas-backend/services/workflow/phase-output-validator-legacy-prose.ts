/**
 * phase-output-validator-legacy-prose
 *
 * The wording-based verdict for a verify.md that carries no claim block. The
 * save gates require a claim (task 1799); this remains only for the zero-diff
 * conflict-resolution exception. Removal conditions and steps:
 * docs/verify-claim-legacy-removal.md.
 */
import type { ValidationResult } from './phase-output-validator';
import { findTestCountContradiction } from './verify-test-counts';
import { hasNonpassingVerifyVerdict } from './nonpassing-verify-verdict';
import { isPublicationOnlyPartial } from './publication-only-partial';
import { stripNonEvidenceRegions } from './verify-scan-text';
import {
  NONPASSING_VERDICT_SUMMARY,
  VERIFY_REQUIRED_SECTIONS,
  quoteNonpassingRows,
  validateSections,
} from './phase-output-validator-sections';
import {
  collectFailureSignals,
  hasExplicitFailureVerdictLine,
} from './phase-output-validator-failure-signals';
import {
  parseOutOfScopeCriteria,
  isDeclaredScopeReductionOnly,
} from './plan-out-of-scope-criteria';

/**
 * Judge a verify.md from its wording.
 *
 * Looks for the contradiction where the report says "全テスト通過 / all tests
 * pass" while the embedded test summary indicates `failed` / `exit 1` / `× N
 * tests` (a verifier was observed claiming 12 passes for changes that broke 10
 * tests), and for an explicit failed or partial verdict.
 *
 * @param content - verify.md body without a claim block / 申告ブロックを含まない本文
 * @param planContent - plan.md body; criteria it declares out of scope are not held against the report / plan.md 本文（非対象宣言の基準は不合格にしない）
 * @returns Validation result with contradiction details when applicable / 判定結果
 */
export function validateVerifyByProse(content: string, planContent?: string): ValidationResult {
  // A `⚠️ 一部失敗` explained only by push/PR/CI/merge still pending is not a
  // failed implementation: those steps run AFTER this report. 94 of 96 such
  // bounces in the week to 2026-09-20 stated the technical checks passed.
  // Likewise when the plan itself declared every remaining criterion out of scope.
  if (
    hasNonpassingVerifyVerdict(content) &&
    !isPublicationOnlyPartial(content) &&
    !isDeclaredScopeReductionOnly(content, parseOutOfScopeCriteria(planContent))
  ) {
    return {
      ok: false,
      missingSections: [],
      severity: 90,
      summary: NONPASSING_VERDICT_SUMMARY + quoteNonpassingRows(content),
    };
  }
  const sectionResult = validateSections(content, VERIFY_REQUIRED_SECTIONS, 'verify.md');
  if (!sectionResult.ok) return sectionResult;

  // Contradiction scanning runs on the stripped text so repair-feedback quotes
  // and ```text (deliberate-RED evidence) fences cannot fake a failure signal.
  const scanText = stripNonEvidenceRegions(content);
  const countContradiction = findTestCountContradiction(scanText);
  if (countContradiction) {
    return { ok: false, missingSections: [], severity: 80, summary: countContradiction };
  }
  const { claimsAllPass, failureHits } = collectFailureSignals(scanText);

  if (claimsAllPass && failureHits.length > 0) {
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

  if (hasExplicitFailureVerdictLine(scanText)) {
    return {
      ok: false,
      missingSections: [],
      severity: 90,
      summary: 'verify.md explicitly marks the verification as failed.',
    };
  }

  return sectionResult;
}
