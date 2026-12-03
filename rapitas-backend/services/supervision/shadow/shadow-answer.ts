/**
 * shadow-answer
 *
 * Drafts what ラピ would answer to one waiting question pause, with and without
 * past knowledge, and stores both drafts. Only an unanswered pause is drafted,
 * so the operator's answer never reaches the draft. NOT responsible for
 * applying an answer (nothing of the task is written) or for judging.
 */
import { createHash } from 'node:crypto';
import { sendAIMessage } from '../../../utils/ai-client';
import {
  answerQuestionWithEvidence,
  questionSearchText,
  type AnswerChooser,
  type RapiAnswer,
} from '../../assistant/evidence/answer-question';
import { wrapEvidenceForPrompt } from '../../assistant/evidence/evidence-render';
import { gatherDecisionEvidence } from '../../assistant/evidence/gather-decision-evidence';
import {
  loadLessons,
  wrapLessonsForPrompt,
  wrapQuestionBodyForPrompt,
  type LessonsReader,
} from '../../assistant/lessons-source';
import {
  parseQuestionOptionsBlock,
  type ParsedQuestionBlock,
} from '../../workflow/question-options-parser';
import { isAnswerRow, questionKindOf } from '../answer-records/answer-record-group';
import type { TransitionRow } from '../answer-records/answer-record-collect';
import { categorizeQuestion, categorizeRecord } from '../answer-records/question-category';
import { questionNeedsHuman } from '../decision-inbox-question';
import { createShadowRowOnce, readTaskTransitions } from './shadow-records';
import {
  SHADOW_BODY_MAX_CHARS,
  SHADOW_TEXT_MAX_CHARS,
  type ShadowDb,
  type ShadowTx,
  type ShadowVariant,
} from './shadow-types';

/** An answer appended to question.md (`## 回答`, optionally with a label). */
const ANSWER_HEADING = /^#{1,3}[^\S\r\n]*回答[^\S\r\n]*(?:[（(][^\r\n]*)?\r?$/m;

const FREE_TEXT_PROMPT = [
  'あなたは開発タスクの監督「ラピ」です。担当の質問への回答案を日本語で書きます。',
  '回答と、そう判断した理由を短く書く。分からないことは分からないと書く。',
].join('\n');

/** Replacements and test seams of one draft. */
export interface ShadowAnswerDeps {
  chooser?: AnswerChooser;
  lessonsReader?: LessonsReader;
  now?: Date;
  /** Test seam: after the existing key is read, inside the save. */
  afterRead?: () => Promise<void>;
  /** Test seam: after the drafts, before the save. */
  beforeSave?: () => Promise<void>;
}

interface Snapshot {
  rows: TransitionRow[];
  pause: TransitionRow;
  content: string;
  themeId: number | null;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * The pause and its question, only while no answer can be in them: the task
 * waits, this is its newest pause, no answer transition followed it and the
 * question carries no appended answer.
 */
async function readUnanswered(
  db: Pick<ShadowTx, 'task' | 'workflowTransition' | 'workflowFile'>,
  taskId: number,
  pauseTransitionId: number,
): Promise<Snapshot | null> {
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: { id: true, workflowStatus: true, themeId: true },
  });
  if (task?.workflowStatus !== 'awaiting_question') return null;
  const rows = await readTaskTransitions(db, taskId);
  const pauses = rows.filter((t) => t.toStatus === 'awaiting_question');
  const pause = pauses[pauses.length - 1];
  if (!pause || pause.id !== pauseTransitionId) return null;
  if (rows.some((t) => t.id > pause.id && isAnswerRow(t))) return null;
  const file = await db.workflowFile.findFirst({
    where: { taskId, fileType: 'question' },
    select: { content: true },
  });
  if (!file || ANSWER_HEADING.test(file.content)) return null;
  return { rows, pause, content: file.content, themeId: task.themeId };
}

const variantOf = (a: Pick<RapiAnswer, 'outcome' | 'reason' | 'selections' | 'decisionText'>) => ({
  outcome: a.outcome,
  reason: a.reason ?? null,
  selections: a.selections,
  text: a.decisionText.slice(0, SHADOW_TEXT_MAX_CHARS),
});

const escalate = (reason: NonNullable<RapiAnswer['reason']>): ShadowVariant => ({
  outcome: 'escalate',
  reason,
  selections: [],
  text: '',
});

interface DraftInput {
  content: string;
  taskId: number;
  themeId: number | null;
  asOf: Date;
  block: ParsedQuestionBlock | null;
  questionKind: string | null;
  useKnowledge: boolean;
}

/** A free-text draft, read with the same safeguards as the choice answer. */
async function draftFreeText(input: DraftInput, deps: ShadowAnswerDeps): Promise<ShadowVariant> {
  const lessons = await loadLessons(deps.lessonsReader);
  if (lessons.status !== 'ok') return escalate('lessons_unavailable');
  const body = questionSearchText(input.content);
  // The options block is cut from the body, so any offered choices are listed again here.
  const summaries = (input.block?.questions ?? []).map((q) =>
    [`${q.id}: ${q.summary}`, ...q.options.map((o) => `  - ${o.key}: ${o.label}`)].join('\n'),
  );
  const evidence = input.useKnowledge
    ? await gatherDecisionEvidence(
        {
          kind: 'question',
          text: [body, ...summaries].join('\n').slice(0, 3000),
          taskId: input.taskId,
          themeId: input.themeId,
          files: [],
          questionKind: input.questionKind,
          asOf: input.asOf,
        },
        { now: deps.now },
      )
    : null;
  if (
    evidence &&
    (evidence.status === 'unavailable' || evidence.failedSources.includes('knowledge'))
  ) {
    return escalate('evidence_unavailable');
  }
  if (evidence?.needsHuman) return escalate('needs_human');
  const prompt = [
    wrapLessonsForPrompt(lessons.text),
    wrapQuestionBodyForPrompt(body, SHADOW_BODY_MAX_CHARS),
    summaries.join('\n'),
    evidence ? wrapEvidenceForPrompt(evidence.text) : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const chooser: AnswerChooser =
    deps.chooser ??
    (async ({ systemPrompt, prompt: content }) =>
      (
        await sendAIMessage({
          provider: 'ollama',
          systemPrompt,
          maxTokens: 1024,
          messages: [{ role: 'user', content }],
        })
      ).content);
  let text: string;
  try {
    text = (await chooser({ systemPrompt: FREE_TEXT_PROMPT, prompt })).trim();
  } catch {
    return escalate('model_unavailable');
  }
  if (!text) return escalate('invalid_choice');
  return {
    outcome: 'answered',
    reason: null,
    selections: [],
    text: text.slice(0, SHADOW_TEXT_MAX_CHARS),
  };
}

async function draft(
  input: DraftInput,
  freeText: boolean,
  deps: ShadowAnswerDeps,
): Promise<ShadowVariant> {
  if (freeText) return draftFreeText(input, deps);
  return variantOf(
    await answerQuestionWithEvidence({
      questionMarkdown: input.content,
      taskId: input.taskId,
      themeId: input.themeId,
      useKnowledge: input.useKnowledge,
      asOf: input.asOf,
      bodyMaxChars: SHADOW_BODY_MAX_CHARS,
      chooser: deps.chooser,
      lessonsReader: deps.lessonsReader,
      now: deps.now,
    }),
  );
}

/**
 * Draft and store the shadow answer of one pause.
 *
 * @param db - Prisma client slice. / クライアント
 * @param taskId - Task id. / タスクID
 * @param pauseTransitionId - The `awaiting_question` transition. / 停止の遷移ID
 * @param deps - Replacements and test seams. / 差し替え
 * @returns `ineligible` (already answered or moved on), `discarded` (it moved on
 *   while drafting), `exists` or `created`. / 結果
 * @throws When the DB cannot be read or written; nothing is stored then. / DB の失敗
 */
export async function generateShadowAnswer(
  db: ShadowDb,
  taskId: number,
  pauseTransitionId: number,
  deps: ShadowAnswerDeps = {},
): Promise<'created' | 'exists' | 'discarded' | 'ineligible'> {
  const snapshot = await readUnanswered(db, taskId, pauseTransitionId);
  if (!snapshot) return 'ineligible';
  const { content, pause, themeId } = snapshot;
  const block = parseQuestionOptionsBlock(content);
  const questionKind = questionKindOf(
    { key: `pause:${pause.id}`, pause, rows: [] },
    pause,
    block?.kind,
  );
  const freeText = !block || block.questions.some((q) => q.options.length === 0);
  const categories = (block?.questions ?? []).map((q) =>
    categorizeQuestion({
      questionId: q.id,
      pauseCause: pause.cause,
      questionKind,
      optionCount: q.options.length,
      recommended: q.recommended,
    }),
  );
  const input = {
    content,
    taskId,
    themeId,
    // Evidence older than the pause only, so this pause's answer is never searched.
    asOf: pause.createdAt,
    block,
    questionKind,
  };
  const withKnowledge = await draft({ ...input, useKnowledge: true }, freeText, deps);
  const withoutKnowledge = await draft({ ...input, useKnowledge: false }, freeText, deps);
  await deps.beforeSave?.();
  const questionSha256 = sha256(content);
  return createShadowRowOnce(
    db,
    {
      version: 1,
      key: `pause:${pause.id}`,
      taskId,
      pauseTransitionId: pause.id,
      pausedAt: pause.createdAt.toISOString(),
      state: 'pending',
      questionSha256,
      questionIds: block?.questions.map((q) => q.id) ?? [],
      category: categorizeRecord(categories, questionKind),
      freeText,
      needsHuman: questionNeedsHuman(content),
      bodyTruncated: questionSearchText(content).length > SHADOW_BODY_MAX_CHARS,
      variants: { withKnowledge, withoutKnowledge },
      verdicts: null,
      closedReason: null,
      answeredAt: null,
      judgedAt: null,
    },
    {
      afterRead: deps.afterRead,
      // The model calls take a while; the operator may have answered meanwhile.
      confirm: async (tx) => {
        const again = await readUnanswered(tx, taskId, pauseTransitionId);
        return again !== null && sha256(again.content) === questionSha256;
      },
    },
  );
}
