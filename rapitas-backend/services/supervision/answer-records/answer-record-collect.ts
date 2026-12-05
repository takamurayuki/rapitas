/**
 * answer-record-collect
 *
 * Builds one answer record per answered question pause from the transitions
 * and question.md versions already in the DB. Read-only and deterministic, so
 * running it again yields the same keys. Not responsible for storing records.
 */
import { BOUNCE_CAUSES } from '../../self-improvement/loop-metrics';
import { parseQuestionOptionsBlock } from '../../workflow/question-options-parser';
import { readQuestionMetadata } from '../../workflow/question-kind-resolver';
import { locateAnswers, type QuestionVersionRow } from '../question-answer-locator';
import { categorizeQuestion, categorizeRecord } from './question-category';
import { computeOutcome } from './answer-record-outcome';
import {
  extractReason,
  instructionAnswer,
  restoreChoice,
  restoreFromInstruction,
} from './answer-record-selection';
import {
  byPriority,
  groupAnswers,
  inEffectAt,
  isAnswerRow,
  primaryOf,
  questionKindOf,
  selectionsOf,
  str,
  type TransitionRow,
} from './answer-record-group';
import {
  ANSWER_CAUSES,
  type AnswerCause,
  type AnswerRecord,
  type AnswerRecordQuestion,
  type UnknownReason,
} from './answer-record-types';

export type { TransitionRow } from './answer-record-group';

/** The read-only slice of the Prisma client the collection uses. */
export interface AnswerRecordReadDb {
  workflowTransition: { findMany(args: unknown): Promise<TransitionRow[]> };
  workflowFileVersion: { findMany(args: unknown): Promise<QuestionVersionRow[]> };
  workflowFile: { findFirst(args: unknown): Promise<{ content: string } | null> };
  task: { findMany(args: unknown): Promise<{ id: number; workflowStatus: string | null }[]> };
}

interface TaskInput {
  taskId: number;
  rows: TransitionRow[];
  versions: QuestionVersionRow[];
  current: string | null;
  taskStatus: string | null | undefined;
  now: Date;
}

/**
 * Build the records of one task from its rows. Pure.
 *
 * @param input - The task's transitions, question versions and status. / タスクの材料
 * @returns One record per recorded pause, in answer order. / 記録の配列
 */
export function buildTaskRecords(input: TaskInput): AnswerRecord[] {
  const { rows, versions, current } = input;
  const groups = groupAnswers(rows);
  const anyPrimary = groups.map((g) => byPriority(g.rows));
  const located = locateAnswers(
    versions,
    current,
    anyPrimary.map((t) => ({ id: t.id, at: t.createdAt })),
  );
  const records: AnswerRecord[] = [];
  groups.forEach((g, i) => {
    const picked = primaryOf(g);
    if (!picked) return;
    const { row: primary, by } = picked;
    const unknown: Record<string, UnknownReason> = {};
    const revision = g.rows.find((t) => t.cause === 'plan_revision_requested');
    const instruction = revision ? str(readQuestionMetadata(revision.metadata).instruction) : null;
    let questionBefore: string | null;
    let answerText: string | null;
    if (primary.cause === 'plan_revision_requested') {
      const eff = inEffectAt(versions, current, primary.createdAt);
      questionBefore = eff.content;
      if (eff.error) unknown.questions = eff.error;
      answerText = instruction ? instructionAnswer(instruction) : null;
      if (answerText === null) unknown.answerText = 'answer_body_unrecoverable';
    } else {
      const loc = located.get(anyPrimary[i].id) ?? null;
      questionBefore = loc?.questionBefore ?? null;
      if (!loc) unknown.questions = 'no_prior_version';
      else if (loc.versionError) unknown.questions = loc.versionError;
      answerText = loc?.answerText ?? (instruction ? instructionAnswer(instruction) : null);
      if (answerText === null) {
        unknown.answerText = loc?.answerError ?? loc?.versionError ?? 'no_prior_version';
      }
    }
    const block = questionBefore ? parseQuestionOptionsBlock(questionBefore) : null;
    if (questionBefore && !block) unknown.questions = 'no_options_block';
    const questionKind = questionKindOf(g, primary, block?.kind);
    const picks = selectionsOf(g.rows);
    const fromInstruction =
      block && instruction ? restoreFromInstruction(block.questions, instruction) : null;
    const multi = (block?.questions.length ?? 0) > 1;
    const questions: AnswerRecordQuestion[] | null = block
      ? block.questions.map((q) => {
          const meta = picks.get(q.id);
          const instr = fromInstruction?.questionId === q.id ? fromInstruction.key : null;
          const body = !meta && !instr && answerText ? restoreChoice(q, answerText, multi) : null;
          const selectedKey = meta ?? instr ?? body?.key ?? null;
          return {
            id: q.id,
            summary: q.summary,
            category: categorizeQuestion({
              questionId: q.id,
              pauseCause: g.pause?.cause ?? null,
              questionKind,
              optionCount: q.options.length,
              recommended: q.recommended,
            }),
            options: q.options.map((o) => ({
              key: o.key,
              label: o.label,
              mutatesGate: o.mutatesGate === true,
              requiresOperatorAction: o.requiresOperatorAction === true,
            })),
            recommended: q.recommended ? q.recommended : null,
            selectedKey,
            selectionSource: meta ? 'selections' : instr ? 'instruction' : (body?.source ?? null),
          };
        })
      : null;
    if (questions?.some((q) => q.options.length > 0 && q.selectedKey === null)) {
      unknown.selectedKey = 'no_selection';
    }
    const reason = extractReason(answerText);
    if (reason === null) unknown.reason = unknown.answerText ?? 'answer_body_unrecoverable';
    const ids = g.rows.map((t) => t.id).sort((a, b) => a - b);
    const { outcome, unknown: outcomeUnknown } = computeOutcome({
      lastAnswerId: ids[ids.length - 1],
      windowEndId: groups[i + 1]?.rows[0].id ?? Number.POSITIVE_INFINITY,
      transitions: rows,
      taskStatus: input.taskStatus,
      now: input.now,
    });
    if (outcomeUnknown) unknown.outcome = outcomeUnknown;
    records.push({
      version: 1,
      key: g.key,
      taskId: input.taskId,
      pauseTransitionId: g.pause?.id ?? null,
      answerTransitionIds: ids,
      answerCause: primary.cause as AnswerCause,
      answeredAt: primary.createdAt.toISOString(),
      answeredBy: by,
      category: categorizeRecord(questions?.map((q) => q.category) ?? [], questionKind),
      questionKind,
      questions,
      answerText,
      reason,
      splitDeclined: g.rows.some((t) => t.cause === 'task_fit_split_declined'),
      revisionRequested: revision !== undefined,
      outcome,
      unknownFields: Object.keys(unknown).sort(),
      unknownReasons: unknown,
    });
  });
  return records;
}

/**
 * Collect the answer records of every task from the DB. Read-only.
 *
 * @param db - Read-only DB slice. / 読み取り専用の DB
 * @param now - Time the outcomes are read at. / 結果を読む時刻
 * @returns Every record, ordered by task then answer. / 全記録
 */
export async function collectAnswerRecords(
  db: AnswerRecordReadDb,
  now: Date,
): Promise<AnswerRecord[]> {
  const rows = await db.workflowTransition.findMany({
    where: {
      OR: [
        { cause: { in: [...ANSWER_CAUSES, ...BOUNCE_CAUSES] } },
        { toStatus: 'awaiting_question' },
        // Completions bound each answer's outcome window (answer-record-outcome.ts).
        { toStatus: 'completed' },
      ],
    },
    select: {
      id: true,
      taskId: true,
      cause: true,
      actor: true,
      fromStatus: true,
      toStatus: true,
      createdAt: true,
      metadata: true,
    },
    orderBy: { id: 'asc' },
  });
  const byTask = new Map<number, TransitionRow[]>();
  for (const t of rows) byTask.set(t.taskId, [...(byTask.get(t.taskId) ?? []), t]);
  const answered = [...byTask].filter(([, r]) => r.some(isAnswerRow)).map(([id]) => id);
  const tasks = await db.task.findMany({
    where: { id: { in: answered } },
    select: { id: true, workflowStatus: true },
  });
  const status = new Map(tasks.map((t) => [t.id, t.workflowStatus]));
  const out: AnswerRecord[] = [];
  for (const taskId of answered.sort((a, b) => a - b)) {
    const versions = await db.workflowFileVersion.findMany({
      where: { taskId, fileType: 'question' },
      select: { content: true, archivedAt: true },
      orderBy: { archivedAt: 'asc' },
    });
    const current = await db.workflowFile.findFirst({
      where: { taskId, fileType: 'question' },
      select: { content: true },
    });
    out.push(
      ...buildTaskRecords({
        taskId,
        rows: byTask.get(taskId) ?? [],
        versions,
        current: current?.content ?? null,
        taskStatus: status.has(taskId) ? status.get(taskId) : undefined,
        now,
      }),
    );
  }
  return out;
}
