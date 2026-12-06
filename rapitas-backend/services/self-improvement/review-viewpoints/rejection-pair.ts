/**
 * review-viewpoints/rejection-pair
 *
 * Decides which transition rows repeat a rejection another row carries (one
 * rejection may be written as both verify_repair and adversarial_review_failed).
 * Pure with no workflow or database imports, so out-of-process scripts can use
 * it; not responsible for reading rows or turning them into findings.
 */
import { MISS_SETTLE_MS } from './viewpoint-catalog';

export const REPAIR = 'verify_repair';
export const REVIEW_FAILED = 'adversarial_review_failed';
export const REPLAN = 'requirement_evidence_replan';
export const DIFF_PREFIX = '差分レビュー不合格';
const MISS_SUMMARY_CHARS = 500;

/** A transition row with its metadata already parsed. */
export interface PairRow {
  id: number;
  taskId: number;
  cause: string;
  createdAt: Date;
  meta: Record<string, unknown>;
}

/** The value when it is a string, else an empty string. */
export const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** The non-empty strings of an array; empty for anything else. */
export const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);
const head = (v: string) => v.trim().slice(0, MISS_SUMMARY_CHARS);

/**
 * Whether two instants are close enough to belong to one rejection.
 *
 * @param a - First instant / 時刻
 * @param b - Second instant / 時刻
 * @returns True within the settle window / 待ち時間内か
 */
export const near = (a: Date, b: Date) => Math.abs(a.getTime() - b.getTime()) <= MISS_SETTLE_MS;

/**
 * Whether a transition records the rejection whose reason starts with `summary`.
 *
 * @param row - Parsed transition / 遷移
 * @param summary - Head of the rejection reason / 理由の先頭
 * @returns True when the row carries that rejection / 同じ差し戻しか
 */
export function records(row: PairRow, summary: string): boolean {
  if (row.cause === REPLAN) return false;
  if (row.cause !== REVIEW_FAILED) return head(str(row.meta.reason)) === summary;
  const reasons = list(row.meta.reasons);
  if (reasons.length === 0) return false;
  if (row.meta.source === 'review_hold_accept') return head(reasons[0]!) === summary;
  return summary.startsWith(head(`${DIFF_PREFIX}: ${reasons.join(' / ')}`));
}

/**
 * Rows that repeat a rejection another row carries, mapped to the row kept.
 * An accepted hold keeps its review row; every other pair keeps the bounce row
 * (the CLI epilogue path writes both).
 *
 * @param rows - Parsed transitions / 遷移
 * @returns Shadowed row id to kept row id / 除く行ID→残す行ID
 */
export function shadowedRows(rows: readonly PairRow[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const review of rows.filter((r) => r.cause === REVIEW_FAILED)) {
    const accept = review.meta.source === 'review_hold_accept';
    const bounce = rows.find(
      (r) =>
        r.cause === REPAIR &&
        r.taskId === review.taskId &&
        !out.has(r.id) &&
        near(r.createdAt, review.createdAt) &&
        records(review, head(str(r.meta.reason))),
    );
    if (!bounce) continue;
    if (accept) out.set(bounce.id, review.id);
    else out.set(review.id, bounce.id);
  }
  return out;
}
