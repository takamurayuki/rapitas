/**
 * decision-timeline
 *
 * Orders the operator's decisions by when they were entered, so a later number
 * really is a later decision. Pure; reading the rows is the caller's job.
 */
import type { DescriptionSection } from './description-sections';
import { TASK_DESCRIPTION_UPDATED_CAUSE } from './plan-decision-causes';

/** Where a decision was written. */
export type OperatorDecisionSource =
  | 'description'
  | 'intake_answer'
  | 'question_answer'
  | 'revision';

/** A decision before it is numbered. */
export interface UnnumberedDecision {
  source: OperatorDecisionSource;
  text: string;
  /** Question the answer replied to; context only, never quotable. / 回答先の質問 */
  context?: string;
  /** When it was decided; absent only when no time is known. / 決定日時 */
  decidedAt?: Date;
  /** `decidedAt` is the task's creation time, not a record. / 推定の日時 */
  estimated?: boolean;
  /** Paragraphs giving a reason; absent when none was written. / 理由 */
  reason?: string;
}

/** A transition row the ordering reads. */
export interface TimelineRow {
  id: number;
  createdAt: Date;
  cause: string;
  metadata: string | null;
}

/** Transition causes that carry operator input. */
export const ANSWER_CAUSE = 'question_resolved';
export const REVISION_CAUSE = 'plan_revision_requested';
/**
 * A growth carved out to a follow-up task (task 1622). Read as a later decision
 * so it overrides an earlier answer that had widened the scope (d3).
 */
export const CARVE_OUT_CAUSE = 'plan_growth_carved_out';

/** Revision source written by the unattended auto-adopt path. */
const AUTO_ADOPTED_SOURCE = 'システム（自動採用）';

function parseMetadata(raw: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The paragraphs that state a reason. Whole paragraphs, so an answer covering
 * several items keeps which item each reason belongs to.
 */
function withReason(decision: UnnumberedDecision): UnnumberedDecision {
  const reason = decision.text
    .split(/\r?\n[ \t]*\r?\n/)
    .filter((paragraph) => /理由\s*[:：]/.test(paragraph))
    .map((paragraph) => paragraph.trim())
    .join('\n');
  return reason ? { ...decision, reason } : decision;
}

function fromTransition(row: TimelineRow): UnnumberedDecision | null {
  const meta = parseMetadata(row.metadata);
  if (row.cause === CARVE_OUT_CAUSE) {
    const text = typeof meta.instruction === 'string' ? meta.instruction.trim() : '';
    return text ? { source: 'revision', text } : null;
  }
  if (row.cause === REVISION_CAUSE) {
    if (meta.source === AUTO_ADOPTED_SOURCE) return null;
    const text = typeof meta.instruction === 'string' ? meta.instruction.trim() : '';
    return text ? { source: 'revision', text } : null;
  }
  if (row.cause !== ANSWER_CAUSE) return null;
  const answer = meta.operatorAnswer as { answer?: unknown; questionExcerpt?: unknown } | undefined;
  const text = typeof answer?.answer === 'string' ? answer.answer.trim() : '';
  if (!text) return null;
  const context = typeof answer?.questionExcerpt === 'string' ? answer.questionExcerpt : undefined;
  return { source: 'question_answer', text, ...(context ? { context } : {}) };
}

/**
 * Merge description sections and answers into input order. A section is dated by
 * the latest update that added it; without such a record it counts as written
 * at creation, before every transition — never guessed to be the newest.
 *
 * @param sections - Sections of the current description. / 現在の説明の節
 * @param rows - Answer, revision and description-update rows. / 遷移
 * @param createdAt - Task creation time, the estimate for unrecorded sections. / 作成日時
 * @returns Decisions, oldest first. / 入力順の決定
 */
export function orderDecisions(
  sections: DescriptionSection[],
  rows: TimelineRow[],
  createdAt?: Date,
): UnnumberedDecision[] {
  const ordered = [...rows].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id,
  );
  const addedAt = new Map<string, number>();
  ordered.forEach((row, position) => {
    if (row.cause !== TASK_DESCRIPTION_UPDATED_CAUSE) return;
    const { added } = parseMetadata(row.metadata);
    if (!Array.isArray(added)) return;
    for (const entry of added as { kind?: unknown; hash?: unknown }[]) {
      addedAt.set(`${String(entry?.kind)}:${String(entry?.hash)}`, position);
    }
  });

  // -1 places creation-time sections first; the stable sort keeps document order.
  // NOTE: The estimated date never feeds the ordering: a split child is created
  // after the decisions it inherited.
  const timed: { position: number; decision: UnnumberedDecision }[] = sections.map((s) => {
    const position = addedAt.get(`${s.kind}:${s.hash}`);
    const dated = position === undefined ? createdAt : ordered[position].createdAt;
    return {
      position: position ?? -1,
      decision: {
        source: s.kind === 'decision' ? 'description' : 'intake_answer',
        text: s.text,
        ...(dated ? { decidedAt: dated } : {}),
        ...(dated && position === undefined ? { estimated: true } : {}),
      },
    };
  });
  ordered.forEach((row, position) => {
    const decision = fromTransition(row);
    if (decision) timed.push({ position, decision: { ...decision, decidedAt: row.createdAt } });
  });
  return timed.sort((a, b) => a.position - b.position).map((t) => withReason(t.decision));
}
