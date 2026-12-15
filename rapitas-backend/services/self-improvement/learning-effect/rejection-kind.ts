/**
 * learning-effect/rejection-kind
 *
 * Decides whether a transition counts as a rejection and sorts it into one kind
 * by fixed rules over its cause and reason text (no model involved). Not
 * responsible for reading, deduplicating or counting rows.
 */
import { classifyBounceReason } from '../bounce-reason-classifier';
import { classifyDiffReviewReason } from '../diff-review-reason-classifier';
import { DIFF_PREFIX, REVIEW_FAILED, list, str } from '../review-viewpoints/rejection-pair';

/** Every kind, in the order tables list them. */
export const REJECTION_KINDS = [
  'merge_conflict',
  'decision_mismatch',
  'scope_growth',
  'ci_failure',
  'verify_contradiction',
  'environment',
  'plan_gap',
  'diff_review',
  'implementation_gap',
  'requirement_replan',
  'research_redo',
  'plan_redo',
  'blocked_stop',
  'other',
] as const;

export type RejectionKind = (typeof REJECTION_KINDS)[number];

const REQUIREMENT_CAUSES = ['requirement_evidence_replan', 'requirement_replan_budget_exhausted'];
const RESEARCH_CAUSES = ['research_critic_failed', 'research_critic_exhausted'];
const PLAN_CAUSES = [
  'plan_critic_failed',
  'plan_critic_exhausted',
  'plan_invalid_replan',
  'plan_invalid_replan_exhausted',
  'manual_plan_rejected',
  'plan_revision_requested',
];
const STOP_CAUSES = ['verify_repair_non_convergence', 'verify_repair_lifetime_exceeded'];

/** Causes counted as a rejection whatever their metadata says. */
export const REJECTION_CAUSES: readonly string[] = [
  'verify_repair',
  'ci_repair',
  REVIEW_FAILED,
  ...REQUIREMENT_CAUSES,
  ...RESEARCH_CAUSES,
  ...PLAN_CAUSES,
  'plan_growth_hold',
  'auto_merge_conflict_filed',
  ...STOP_CAUSES,
];

// NOTE: 「競合状態」 is a concurrency finding, not a branch conflict, hence the lookahead.
const MERGE_CONFLICT =
  /merge conflict|(?:マージ|develop|ベース|base branch)[^。\n]{0,20}(?:競合(?!状態)|コンフリクト)|(?:競合(?!状態)|コンフリクト)[^。\n]{0,10}(?:マージ|develop)/i;
// NOTE: Replan reasons routinely end with 「制約にも反しません」, so a negated
// verb must not count as a mismatch.
const NEGATED = '(?!し?(?:ない|ません|ず)|せず|わない|(?:は|も)(?:ない|ありません))';
const DECISION =
  '(?:決定事項|(?:以前|承認済み)の決定|決定との|(?:オペレーター|運用者)の(?:回答|決定)|制約)';
const DECISION_MISMATCH = new RegExp(
  `${DECISION}[^。\n]{0,30}(?:食い違|矛盾|違反|反し|反する)${NEGATED}|` +
    `(?:食い違|矛盾|違反)${NEGATED}[^。\n]{0,15}(?:決定事項|(?:オペレーター|運用者)の回答)`,
);
// NOTE: 「スコープ外」 alone names a task field, so only drift wording counts.
const SCOPE_GROWTH = /計画外|範囲の膨張|範囲が膨(?:張|らん)|スコープ(?:逸脱|違反)/;
// The verify gate's fixed headline. The shared classifier reads a 「なし」 inside
// the quoted lines as negating it.
const GATE_CONTRADICTION = /^verify\.md self-contradicts:/;

/**
 * Read transition metadata, whether the API sent an object or a JSON string.
 *
 * @param metadata - Raw metadata / 生のメタデータ
 * @returns The object; `{}` when absent or broken, so the row is still counted / 無ければ空
 */
export function parseMeta(metadata: unknown): Record<string, unknown> {
  let value = metadata;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/**
 * Whether a transition counts as a rejection.
 *
 * @param cause - Transition cause / 原因
 * @param meta - Parsed metadata / メタデータ
 * @returns True for a listed cause or a row marked as stopping the task / 対象か
 */
export function isTargetRow(cause: string, meta: Record<string, unknown>): boolean {
  // NOTE: A stop leaves toStatus on the stage; only this metadata mark shows it
  // (services/workflow/blocked-task-write.ts).
  return REJECTION_CAUSES.includes(cause) || meta.taskStatusTo === 'blocked';
}

/**
 * The reason wording of a rejection.
 *
 * @param meta - Parsed metadata / メタデータ
 * @returns `reason` and `reasons[]` joined by newlines / 理由文
 */
export function reasonText(meta: Record<string, unknown>): string {
  return [str(meta.reason), ...list(meta.reasons)].filter(Boolean).join('\n');
}

/**
 * Sort one rejection into a kind; the first matching rule wins.
 *
 * @param cause - Transition cause / 原因
 * @param meta - Parsed metadata / メタデータ
 * @returns The kind; `other` when no rule matches / 種類
 */
export function classifyRejection(cause: string, meta: Record<string, unknown>): RejectionKind {
  const text = reasonText(meta);
  const diffRow = cause === REVIEW_FAILED || str(meta.reason).startsWith(DIFF_PREFIX);
  const diff = diffRow ? classifyDiffReviewReason(text) : 'unclassified';

  if (cause === 'auto_merge_conflict_filed' || MERGE_CONFLICT.test(text)) return 'merge_conflict';
  if (DECISION_MISMATCH.test(text)) return 'decision_mismatch';
  if (cause === 'plan_growth_hold' || SCOPE_GROWTH.test(text) || diff === 'scope_drift') {
    return 'scope_growth';
  }
  if (cause === 'ci_repair') return 'ci_failure';
  if (GATE_CONTRADICTION.test(text)) return 'verify_contradiction';
  const bounce = classifyBounceReason(text);
  if (bounce === 'verify_contradiction' || bounce === 'environment') return bounce;
  if (bounce === 'plan_gap' || diff === 'plan_gap') return 'plan_gap';
  if (bounce === 'diff_review' || cause === REVIEW_FAILED) return 'diff_review';
  if (bounce === 'implementation_gap') return bounce;
  if (REQUIREMENT_CAUSES.includes(cause)) return 'requirement_replan';
  if (RESEARCH_CAUSES.includes(cause)) return 'research_redo';
  if (PLAN_CAUSES.includes(cause)) return 'plan_redo';
  if (meta.taskStatusTo === 'blocked' || STOP_CAUSES.includes(cause)) return 'blocked_stop';
  return 'other';
}
