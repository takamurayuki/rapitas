/**
 * answer-record-group
 *
 * Groups a task's answer transitions by the question pause they answer, and
 * decides which one is the recorded answer and who gave it. Pure; no I/O.
 */
import {
  readQuestionMetadata,
  resolveExplicitOrDefaultKind,
} from '../../workflow/question-kind-resolver';
import type { QuestionVersionRow } from '../question-answer-locator';
import {
  ANSWER_CAUSES,
  AUTO_ADOPT_MARKER,
  HUMAN_REVISION_SOURCE,
  PROXY_LABEL,
  PROXY_REVISION_SOURCE,
  type AnswerCause,
  type AnsweredBy,
} from './answer-record-types';

/** One transition row as read. */
export interface TransitionRow {
  id: number;
  taskId: number;
  cause: string;
  actor: string;
  fromStatus: string | null;
  toStatus: string;
  createdAt: Date;
  metadata: unknown;
}

const PRIORITY: AnswerCause[] = [
  'question_resolved',
  'intake_question_answered',
  'plan_revision_requested',
  'task_fit_split_declined',
];
const KINDS = new Set(['spec_change', 'execution_continuation', 'completion_confirmation']);
/** The value when it is a string, else null. */
export const str = (v: unknown) => (typeof v === 'string' ? v : null);

/** The answer transitions of one pause (or of one pause-less answer). */
export interface Group {
  key: string;
  pause: TransitionRow | null;
  rows: TransitionRow[];
}

/**
 * Whether a transition carries an operator's answer.
 *
 * @param t - Transition row. / 遷移
 * @returns True for an answer row. / 回答の遷移なら true
 */
export function isAnswerRow(t: TransitionRow): boolean {
  if (!(ANSWER_CAUSES as readonly string[]).includes(t.cause)) return false;
  // Only revisions an answer was routed to; a revise-plan request is not an answer.
  return (
    t.cause !== 'plan_revision_requested' || readQuestionMetadata(t.metadata).routing === 'revision'
  );
}

/** Who answered; `auto` rows are never recorded, `attached` rows only ride along. */
function sourceOf(t: TransitionRow): AnsweredBy | 'auto' | 'attached' {
  const meta = readQuestionMetadata(t.metadata);
  if (t.cause === 'task_fit_split_declined') return 'attached';
  if (t.actor !== 'user') return 'auto';
  if (t.cause === 'plan_revision_requested') {
    const source = str(meta.source) ?? '';
    if (source.includes(AUTO_ADOPT_MARKER)) return 'auto';
    if (source === PROXY_REVISION_SOURCE) return 'proxy';
    // NOTE: Only the person's own label counts; a missing or unknown source is not guessed.
    return source === HUMAN_REVISION_SOURCE ? 'human' : 'unknown';
  }
  const label = str(meta.sourceLabel);
  if (label === PROXY_LABEL) return 'proxy';
  if (label?.includes(AUTO_ADOPT_MARKER)) return 'auto';
  // NOTE: A row without a label predates the label (any cause); it may have been a proxy, so it is not guessed.
  return label === null ? 'unknown' : 'human';
}

/**
 * Answers grouped by the pause they answer (the newest pause before them).
 *
 * @param rows - The task's transitions, ascending by id. / タスクの遷移
 * @returns Groups ordered by their first answer. / 停止ごとの回答
 */
export function groupAnswers(rows: TransitionRow[]): Group[] {
  const pauses = rows.filter((t) => t.toStatus === 'awaiting_question');
  const groups = new Map<string, Group>();
  for (const a of rows.filter(isAnswerRow)) {
    const before = pauses.filter((p) => p.id < a.id);
    const pause = before.length > 0 ? before[before.length - 1] : null;
    const key = pause ? `pause:${pause.id}` : `answer:${a.id}`;
    const g: Group = groups.get(key) ?? { key, pause, rows: [] };
    g.rows.push(a);
    groups.set(key, g);
  }
  return [...groups.values()].sort((x, y) => x.rows[0].id - y.rows[0].id);
}

/** The row a record is built from: question_resolved first, a split decline last. */
export const byPriority = (rows: TransitionRow[]) =>
  [...rows].sort(
    (x, y) => PRIORITY.indexOf(x.cause as AnswerCause) - PRIORITY.indexOf(y.cause as AnswerCause),
  )[0];

/**
 * The recorded main row and who answered, or null when the pause was answered automatically.
 *
 * @param g - One pause's answers. / 停止の回答
 * @returns The main row and answerer, or null. / 主となる遷移と回答者
 */
export function primaryOf(g: Group): { row: TransitionRow; by: AnsweredBy } | null {
  const sources = g.rows.map((t) => ({ t, s: sourceOf(t) }));
  const eligible = sources.filter((x) => x.s !== 'auto' && x.s !== 'attached');
  if (eligible.length > 0) {
    const row = byPriority(eligible.map((x) => x.t));
    return { row, by: sourceOf(row) as AnsweredBy };
  }
  // A split decline alone still records the person's choice; one beside an
  // automatic answer came from that answer and is not recorded.
  if (sources.every((x) => x.s === 'attached')) return { row: g.rows[0], by: 'unknown' };
  return null;
}

/**
 * The question kind of the pause, from its metadata, else from its cause.
 *
 * @param g - One pause's answers. / 停止の回答
 * @param primary - The main answer row. / 主となる遷移
 * @param blockKind - `kind` of the options block, if any. / 選択肢ブロックの kind
 * @returns The kind, or null when unknown. / 質問の kind
 */
export function questionKindOf(
  g: Group,
  primary: TransitionRow,
  blockKind?: string,
): string | null {
  if (g.pause) {
    const m = readQuestionMetadata(g.pause.metadata);
    const recorded = str(m.kind);
    if (recorded && KINDS.has(recorded)) return recorded;
    return resolveExplicitOrDefaultKind({
      cause: g.pause.cause,
      explicitKind: blockKind,
      currentStatus: str(m.previousStatus) ?? g.pause.fromStatus,
    });
  }
  if (primary.cause === 'intake_question_answered') return 'spec_change';
  return str(readQuestionMetadata(primary.metadata).kind);
}

/**
 * The chosen key per question recorded on the rows' metadata.
 *
 * @param rows - One pause's answer rows. / 回答の遷移
 * @returns questionId to selected key. / 質問ごとの選択
 */
export function selectionsOf(rows: TransitionRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of rows) {
    const raw = readQuestionMetadata(t.metadata).selections;
    if (!Array.isArray(raw)) continue;
    for (const s of raw as { questionId?: unknown; selectedKey?: unknown }[]) {
      const id = str(s?.questionId);
      const key = str(s?.selectedKey);
      if (id && key && !out.has(id)) out.set(id, key);
    }
  }
  return out;
}

/**
 * The question.md in effect when a revision was requested (revisions append nothing).
 *
 * @param versions - Archived question.md versions. / 過去版
 * @param current - Current question.md. / 現行内容
 * @param at - Time of the revision. / 改訂の時刻
 * @returns The content, or why it cannot be fixed. / 内容、または特定できない理由
 */
export function inEffectAt(versions: QuestionVersionRow[], current: string | null, at: Date) {
  const later = versions
    .filter((v) => v.archivedAt.getTime() > at.getTime())
    .sort((a, b) => a.archivedAt.getTime() - b.archivedAt.getTime());
  if (later.length > 1 && later[0].archivedAt.getTime() === later[1].archivedAt.getTime()) {
    return { content: null, error: 'answer_version_ambiguous' as const };
  }
  const content = later[0]?.content ?? current;
  return content === null ? { content, error: 'no_prior_version' as const } : { content };
}
