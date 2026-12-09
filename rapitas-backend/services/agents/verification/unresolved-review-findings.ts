/**
 * unresolved-review-findings
 *
 * Reads what the newest DECIDED diff review of a task left open: findings that
 * stop a pass and that no later review or human override has settled. Read-only;
 * what an open finding means for an unanswered jury is decided in
 * jury-unavailable-outcome.ts.
 */
import type { ReviewFinding } from './review-findings';

/** How many `adversarial_review` events are searched for a decided one. */
export const REVIEW_HISTORY_LIMIT = 50;

/**
 * NOTE: Same value as REVIEW_HOLD_RESOLVED_CAUSE of review-hold-state.ts (a test
 * pins the two); not imported because the review must not pull in the hold writer.
 */
export const RESOLVED_CAUSE = 'adversarial_review_hold_resolved';

/** What the previous decided review left behind. */
export type UnresolvedReview =
  | { state: 'unresolved'; findings: ReviewFinding[]; decidedAt: Date }
  | { state: 'resolved' }
  /** No decided review on record. */
  | { state: 'none' }
  /** Could not be established: the caller must treat it as open. */
  | { state: 'unknown' };

interface RecordedReview {
  taskId?: unknown;
  verdict?: unknown;
  jurors?: unknown;
  findings?: unknown;
}

function parseObject(raw: unknown): Record<string, unknown> | null {
  try {
    const v = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface ReviewEvent {
  id?: number;
  payload: unknown;
  createdAt: Date;
}

/** The task's newest review events, newest first. */
async function readReviewEvents(taskId: number): Promise<ReviewEvent[]> {
  const filter = { eventType: 'adversarial_review' as const, correlationId: `task-${taskId}` };
  let rows: ReviewEvent[];
  try {
    const { queryEvents } = await import('../../memory/timeline');
    rows = (await queryEvents({ ...filter, limit: REVIEW_HISTORY_LIMIT })).events;
  } catch (err) {
    // queryEvents fails the whole page on one corrupt payload; read it raw to skip that row.
    if (!(err instanceof SyntaxError)) throw err;
    const { prisma } = await import('../../../config/database');
    rows = await prisma.timelineEvent.findMany({
      where: filter,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: REVIEW_HISTORY_LIMIT,
    });
  }
  return [...rows].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (b.id ?? 0) - (a.id ?? 0),
  );
}

/** A review nobody judged (every reviewer silent) must not hide an older verdict. */
function wasDecided(review: RecordedReview): boolean {
  return (
    Array.isArray(review.jurors) &&
    review.jurors.some((j: { role?: unknown; verdict?: unknown } | null) => {
      return j?.role !== 'verifier' && (j?.verdict === 'pass' || j?.verdict === 'fail');
    })
  );
}

// Same predicate as acceptedHoldReason (review-hold-resolve.ts), minus refuted
// ones, so the human and this gate count the same findings.
function stopsPass(findings: unknown): ReviewFinding[] {
  if (!Array.isArray(findings)) return [];
  return (findings as Array<ReviewFinding | null>).filter(
    (f): f is ReviewFinding =>
      !!f &&
      (f.gating === true || f.verification === 'undetermined') &&
      f.verification !== 'refuted',
  );
}

async function overriddenAfter(taskId: number, at: Date): Promise<boolean> {
  const { prisma } = await import('../../../config/database');
  const rows = await prisma.workflowTransition.findMany({
    where: { taskId, cause: RESOLVED_CAUSE, createdAt: { gt: at } },
    select: { metadata: true, createdAt: true },
  });
  return rows.some(
    (r) => r.createdAt.getTime() > at.getTime() && parseObject(r.metadata)?.action === 'override',
  );
}

/**
 * Find the newest decided review of a task and whether it left something open.
 * A `fail` is open while it has a finding that stops a pass; a `hold` is open
 * regardless (nobody called it a pass). Only a human override settles either —
 * accepting a hold sends it to repair without anyone reading the result.
 * Never throws.
 *
 * @param taskId - Task / 対象タスク
 * @returns The open findings, resolved, none, or unknown / 未解消の状態
 */
export async function readUnresolvedReviewFindings(taskId: number): Promise<UnresolvedReview> {
  try {
    const rows = await readReviewEvents(taskId);
    for (const row of rows) {
      const review = parseObject(row.payload) as RecordedReview | null;
      if (!review || review.taskId !== taskId || !wasDecided(review)) continue;
      if (review.verdict === 'pass') return { state: 'resolved' };
      if (review.verdict !== 'fail' && review.verdict !== 'hold') continue;
      const findings = stopsPass(review.findings);
      if (review.verdict === 'fail' && findings.length === 0) return { state: 'resolved' };
      if (await overriddenAfter(taskId, row.createdAt)) return { state: 'resolved' };
      return { state: 'unresolved', findings, decidedAt: row.createdAt };
    }
    // A full page of undecided events may hide an older fail.
    return { state: rows.length >= REVIEW_HISTORY_LIMIT ? 'unknown' : 'none' };
  } catch {
    return { state: 'unknown' };
  }
}
