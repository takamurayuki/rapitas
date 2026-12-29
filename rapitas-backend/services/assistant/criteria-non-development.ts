/**
 * CriteriaNonDevelopment
 *
 * Takes the development-only findings out of a criteria check, for a roadmap
 * step whose theme is not a development theme (Theme.isDevelopment = false).
 * Not responsible for deciding what a development theme is; the caller passes it.
 */
import { ADEQUATE_SCORE, specFieldLabel } from '../intake/spec-quality-checker';
import type { CriterionIssue } from './criteria-rules';

/** A JSON-array string, an array, or nothing — the shapes the spec columns use. */
export function parseList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Findings that only make sense for software tasks (no test, command or file to point at). */
const DEVELOPMENT_ONLY_CODES: ReadonlySet<string> = new Set([
  'no_check_method',
  'no_unchanged_route',
]);

/** goals carry 40 of the checker's 100 points (spec-quality-checker FIELD_WEIGHTS). */
const GOALS_WEIGHT = 40;

/**
 * Drop the development-only findings.
 *
 * @param issues - Findings of one criterion or of the whole spec / 指摘
 * @returns The findings that still apply / 残る指摘
 */
export function withoutDevelopmentIssues(issues: CriterionIssue[]): CriterionIssue[] {
  return issues.filter((i) => !DEVELOPMENT_ONLY_CODES.has(i.code));
}

/**
 * The findings that apply for the theme kind.
 *
 * @param development - Whether development rules apply / 開発向けの規則を当てるか
 * @param issues - Findings before filtering / 指摘
 * @returns All of them for development, otherwise without the development-only ones / 残る指摘
 */
export function issuesFor(development: boolean, issues: CriterionIssue[]): CriterionIssue[] {
  return development ? issues : withoutDevelopmentIssues(issues);
}

/**
 * Re-score a checker result without the goals field a person's step has no use for.
 *
 * @param spec - The shared checker's result / 共有の採点結果
 * @returns Score out of the remaining 60 points scaled to 100, minus the goals reason / 換算後の採点
 */
export function withoutGoalsPenalty(spec: {
  score: number;
  isAdequate: boolean;
  missing: string[];
  reasons: string[];
}): { score: number; isAdequate: boolean; reasons: string[] } {
  // Only when goals were really absent; supplied goals already earned their points.
  if (!spec.missing.includes('goals')) {
    return { score: spec.score, isAdequate: spec.isAdequate, reasons: spec.reasons };
  }
  const score = Math.min(100, Math.round((spec.score / (100 - GOALS_WEIGHT)) * 100));
  const label = specFieldLabel('goals');
  return {
    score,
    isAdequate: score >= ADEQUATE_SCORE,
    reasons: spec.reasons.filter((r) => !r.includes(label)),
  };
}
