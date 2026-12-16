/**
 * spec-score
 *
 * Derives the document package's score from the mechanical consistency check
 * instead of the model's self-assessment.
 * NOT responsible for the fallback package's score (fixed in fallback-package.ts)
 * nor for adding or changing check rules (spec-consistency.ts owns those).
 */
import { createLogger } from '../../config/logger';
import {
  checkSpecConsistency,
  type SpecDocuments,
  type SpecFinding,
} from '../organization/spec-consistency';

const log = createLogger('claude-md-generator:spec-score');

const ERROR_PENALTY = 15;
const WARNING_PENALTY = 3;
const NO_SCAFFOLD_PENALTY = 20;

/** Score and, only when the check itself failed, why it is 0. */
export interface SpecScoreResult {
  score: number;
  /** Why the check could not run; separate from `degradedReason`. / 検査が動かなかった理由 */
  scoreCheckError?: string;
}

/**
 * Compute the score: 100 − 15 × errors − 3 × warnings, minus 20 when the
 * scaffold has no files, never below 0.
 *
 * @param findings - Result of the consistency check / 整合の検査の結果
 * @param scaffoldCount - Number of accepted scaffold files / 受理された雛形ファイル数
 * @returns Integer score 0-100 / 0〜100の整数
 */
export function computeSpecScore(findings: SpecFinding[], scaffoldCount: number): number {
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  const penalty =
    ERROR_PENALTY * errors +
    WARNING_PENALTY * warnings +
    (scaffoldCount === 0 ? NO_SCAFFOLD_PENALTY : 0);
  return Math.max(0, 100 - penalty);
}

/**
 * Score a generated document set. A check that throws yields 0 plus
 * `scoreCheckError` rather than a made-up number or a failed generation.
 *
 * @param docs - The accepted documents / 受理した文書
 * @param scaffoldCount - Number of accepted scaffold files / 雛形ファイル数
 * @param check - Consistency check, injectable for tests / 検査関数（テストで差し替え可）
 * @returns The score and, on a check failure, its reason / 点数と（失敗時）理由
 */
export function scoreDocumentPackage(
  docs: SpecDocuments,
  scaffoldCount: number,
  check: (docs: SpecDocuments) => SpecFinding[] = checkSpecConsistency,
): SpecScoreResult {
  try {
    return { score: computeSpecScore(check(docs), scaffoldCount) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // The wizard does not show scoreCheckError yet, so the log is the only trace.
    log.warn({ reason }, 'Spec consistency check failed; scoring 0');
    return { score: 0, scoreCheckError: reason };
  }
}
