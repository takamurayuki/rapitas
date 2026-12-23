/**
 * delegation-demotion
 *
 * Whether a delegated kind must go back to shadow answers (task 1746): the
 * outcome of each delegated answer and of the shadow answers it was enabled
 * on, measured the same way, and the comparison. Outcomes are recomputed from
 * the transitions each time (the stored ones are two minutes old). NOT
 * responsible for writing the state row; see delegation-pass.ts.
 */
import {
  activationOfKind,
  DELEGATION_MARKER_KEY,
  isKindActivations,
  parseDelegationMarker,
} from '../../workflow/delegated-answer-marker';
import type { TransitionRow } from '../answer-records/answer-record-collect';
import { isAnswerRow } from '../answer-records/answer-record-group';
import { computeOutcome } from '../answer-records/answer-record-outcome';
import { DELEGATION_WINDOW } from '../shadow/shadow-compare';
import { readTaskTransitions } from '../shadow/shadow-records';
import { JUDGE_SETTLE_MS, type ShadowRow } from '../shadow/shadow-types';
import {
  DELEGATED_ANSWER_CAPABILITY,
  type Baseline,
  type DelegationKind,
  type DelegationState,
} from './delegation-policy';

/** bad: asked again or bounced. good: completed with neither. */
export type OutcomeClass = 'bad' | 'good' | 'unsettled' | 'unreadable';

/** A task's transitions and its status (undefined when the row is gone). */
export interface TaskOutcomeSource {
  transitions: TransitionRow[];
  status: string | null | undefined;
}

/**
 * The outcome of one answer, from the answer to the task's next answer.
 *
 * @param transitions - The task's transitions. / タスクの遷移
 * @param answerId - The answer's transition id. / 回答の遷移ID
 * @param nextAnswerId - First id of the next answer (exclusive). / 次の回答の遷移ID
 * @param status - Task status; undefined when the task is gone. / タスクの状態
 * @param now - Clock. / 現在時刻
 * @returns The class of the outcome. / 結果の分類
 */
export function classifyOutcome(
  transitions: TransitionRow[],
  answerId: number,
  nextAnswerId: number,
  status: string | null | undefined,
  now: Date,
): OutcomeClass {
  const { outcome, unknown } = computeOutcome({
    lastAnswerId: answerId,
    windowEndId: nextAnswerId,
    transitions,
    taskStatus: status,
    now,
  });
  if (unknown) return 'unreadable';
  if (outcome.reQuestioned || (outcome.bounceCount ?? 0) > 0) return 'bad';
  return outcome.completed ? 'good' : 'unsettled';
}

/** First answer id after the next pause that follows `answerId`, else MAX_SAFE_INTEGER. */
function nextAnswerIdAfter(rows: TransitionRow[], answerId: number): number {
  const nextPause = rows.find((t) => t.toStatus === 'awaiting_question' && t.id > answerId);
  const next = nextPause && rows.find((t) => t.id > nextPause.id && isAnswerRow(t));
  return next ? next.id : Number.MAX_SAFE_INTEGER;
}

/** The last answer row of one pause (after it, before the next pause). */
function answerIdOfPause(rows: TransitionRow[], pauseId: number): number | null {
  const nextPause = rows.find((t) => t.toStatus === 'awaiting_question' && t.id > pauseId);
  const answers = rows.filter(
    (t) => t.id > pauseId && (!nextPause || t.id < nextPause.id) && isAnswerRow(t),
  );
  return answers.length ? answers[answers.length - 1].id : null;
}

const classifyIn = (source: TaskOutcomeSource | undefined, answerId: number, now: Date) =>
  !source || source.status === undefined
    ? 'unreadable'
    : classifyOutcome(
        source.transitions,
        answerId,
        nextAnswerIdAfter(source.transitions, answerId),
        source.status,
        now,
      );

/**
 * The shadow outcomes a kind is enabled on: its newest settled judged rows.
 *
 * @param kind - Question kind. / 質問の種類
 * @param rows - Stored shadow rows. / 影の回答の行
 * @param tasks - Transitions and status per task. / タスクごとの遷移と状態
 * @param now - Clock. / 現在時刻
 * @returns The baseline, or null when fewer than 20 are settled. / 基準
 */
export function computeBaseline(
  kind: string,
  rows: ShadowRow[],
  tasks: Map<number, TaskOutcomeSource>,
  now = new Date(),
): Baseline | null {
  const rated = rows
    .filter((r) => r.category === kind && r.state === 'judged' && !r.needsHuman)
    .filter((r) => ['match', 'mismatch'].includes(r.verdicts?.withKnowledge.verdict ?? ''))
    .sort(
      (a, b) =>
        (b.answeredAt ?? '').localeCompare(a.answeredAt ?? '') ||
        b.pauseTransitionId - a.pauseTransitionId,
    );
  const settled: { key: string; bad: boolean }[] = [];
  for (const r of rated) {
    if (settled.length >= DELEGATION_WINDOW) break;
    const source = tasks.get(r.taskId);
    const answerId = source ? answerIdOfPause(source.transitions, r.pauseTransitionId) : null;
    if (answerId === null) continue;
    const outcome = classifyIn(source, answerId, now);
    if (outcome === 'bad' || outcome === 'good')
      settled.push({ key: r.key, bad: outcome === 'bad' });
  }
  if (settled.length < DELEGATION_WINDOW) return null;
  return {
    bad: settled.filter((s) => s.bad).length,
    total: settled.length,
    keys: settled.map((s) => s.key),
  };
}

/** One delegated answer's outcome, newest first. */
export interface DelegatedAnswerResult {
  key: string;
  outcome: OutcomeClass;
}

/** An audit record row as read. */
export interface AuditRow {
  id: number;
  resultJson: string | null;
  createdAt: Date;
}

/** Inputs of {@link assessDelegatedAnswers}. */
export interface AssessInput {
  category: DelegationKind;
  state: DelegationState;
  /** `question_resolved` rows whose metadata mentions the mark. */
  marked: TransitionRow[];
  audits: AuditRow[];
  tasks: Map<number, TaskOutcomeSource>;
  now: Date;
}

/**
 * The outcomes of the current activation's delegated answers. A mark that
 * cannot be read, or an applied answer whose marked transition is missing,
 * is unreadable — the kind is then demoted rather than judged on a guess.
 *
 * @param input - Rows read for one kind. / 1つの種類について読んだ行
 * @returns Outcomes, newest first. / 新しい順の結果
 */
export function assessDelegatedAnswers(input: AssessInput): DelegatedAnswerResult[] {
  const { state, category, now } = input;
  const since = state.activationTransitionId ?? Number.MAX_SAFE_INTEGER;
  const out: (DelegatedAnswerResult & { order: number })[] = [];
  const answeredPauses = new Set<number>();
  for (const t of input.marked) {
    if (t.id <= since) continue;
    const mark = parseDelegationMarker(t.metadata);
    if (mark === 'unparseable') {
      // The kind cannot be read, so every kind active before this row counts it.
      out.push({ key: `transition:${t.id}`, outcome: 'unreadable', order: t.id });
      continue;
    }
    if (!mark || activationOfKind(mark, category) !== state.activationId) continue;
    answeredPauses.add(mark.pauseTransitionId);
    out.push({
      key: `pause:${mark.pauseTransitionId}`,
      outcome: classifyIn(input.tasks.get(t.taskId), t.id, now),
      order: t.id,
    });
  }
  for (const a of input.audits) {
    let rec: {
      category?: unknown;
      kinds?: unknown;
      pauseTransitionId?: unknown;
      appliedAt?: unknown;
    };
    try {
      rec = JSON.parse(a.resultJson ?? '');
      // A mixed record whose kinds cannot be read is as unreadable as broken JSON.
      if (rec?.category === 'mixed' && !isKindActivations(rec.kinds)) throw Error('kinds');
    } catch {
      if (a.createdAt.getTime() >= new Date(state.at).getTime()) {
        out.push({ key: `audit:${a.id}`, outcome: 'unreadable', order: 0 });
      }
      continue;
    }
    if (activationOfKind(rec, category) !== state.activationId) continue;
    if (answeredPauses.has(Number(rec.pauseTransitionId))) continue;
    const appliedAt = new Date(String(rec.appliedAt)).getTime();
    // Applied too recently: the marked transition may still be on its way.
    if (Number.isFinite(appliedAt) && now.getTime() - appliedAt < JUDGE_SETTLE_MS) continue;
    out.push({ key: `audit:${a.id}`, outcome: 'unreadable', order: 0 });
  }
  return out.sort((x, y) => y.order - x.order).map(({ key, outcome }) => ({ key, outcome }));
}

/** Demotion verdict. */
export type DemotionVerdict =
  | { demote: false; bad: number; baselineBad: number | null }
  | { demote: true; reason: 'worse' | 'unreadable'; bad: number; baselineBad: number | null };

/**
 * Compare the newest settled delegated answers with the baseline. More bad
 * outcomes demotes even before 20 have settled; unsettled ones are left out.
 *
 * @param state - The kind's active state. / 種類の状態
 * @param answers - Outcomes, newest first. / 新しい順の結果
 * @returns Whether to demote, and why. / 取り下げるか
 */
export function evaluateDemotion(
  state: DelegationState,
  answers: DelegatedAnswerResult[],
): DemotionVerdict {
  const baselineBad = state.baseline?.bad ?? null;
  const settled = answers
    .filter((a) => a.outcome === 'bad' || a.outcome === 'good')
    .slice(0, DELEGATION_WINDOW);
  const bad = settled.filter((a) => a.outcome === 'bad').length;
  if (baselineBad === null || answers.some((a) => a.outcome === 'unreadable')) {
    return { demote: true, reason: 'unreadable', bad, baselineBad };
  }
  if (bad > baselineBad) return { demote: true, reason: 'worse', bad, baselineBad };
  return { demote: false, bad, baselineBad };
}

/** The slice of the Prisma client {@link readDelegatedAnswers} uses. */
export interface DemotionReadDb {
  workflowTransition: { findMany(args: unknown): Promise<TransitionRow[]> };
  assistantAction: { findMany(args: unknown): Promise<AuditRow[]> };
  task: { findUnique(args: unknown): Promise<{ workflowStatus: string | null } | null> };
}

/**
 * Read and assess the current activation's delegated answers of one kind.
 *
 * @param db - Prisma client slice. / クライアント
 * @param category - Question kind. / 質問の種類
 * @param state - The kind's active state. / 種類の状態
 * @param now - Clock. / 現在時刻
 * @returns Outcomes, newest first. / 新しい順の結果
 * @throws When the DB cannot be read; the caller then skips the kind. / 読み取り失敗
 */
export async function readDelegatedAnswers(
  db: DemotionReadDb,
  category: DelegationKind,
  state: DelegationState,
  now: Date,
): Promise<DelegatedAnswerResult[]> {
  const marked = await db.workflowTransition.findMany({
    where: {
      cause: 'question_resolved',
      id: { gt: state.activationTransitionId ?? Number.MAX_SAFE_INTEGER },
      metadata: { contains: `"${DELEGATION_MARKER_KEY}":` },
    },
    orderBy: { id: 'asc' },
  });
  const audits = await db.assistantAction.findMany({
    where: { capabilityId: DELEGATED_ANSWER_CAPABILITY },
    select: { id: true, resultJson: true, createdAt: true },
  });
  const tasks = new Map<number, TaskOutcomeSource>();
  for (const taskId of new Set(marked.map((t) => t.taskId))) {
    const task = await db.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true },
    });
    tasks.set(taskId, {
      transitions: await readTaskTransitions(db, taskId),
      status: task ? task.workflowStatus : undefined,
    });
  }
  return assessDelegatedAnswers({ category, state, marked, audits, tasks, now });
}
