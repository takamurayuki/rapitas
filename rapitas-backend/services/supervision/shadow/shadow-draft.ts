/**
 * shadow-draft
 *
 * The two drafts (with and without past knowledge) of one question text, and the
 * row fields that come from it; shared by the waiting and the missed pauses. NOT
 * responsible for choosing the text or for storing anything.
 */
import { createHash } from 'node:crypto';
import { sendAIMessage } from '../../../utils/ai-client';
import {
  answerQuestionWithEvidence,
  questionSearchText,
  type AnswerChooser,
  type RapiAnswer,
} from '../../assistant/evidence/answer-question';
import { invalidChoiceOf } from '../../assistant/evidence/choice-format';
import {
  settleDraftAgainstRecommendation,
  type ShadowGuard,
} from '../../assistant/evidence/recommendation-guard';
import { wrapEvidenceForPrompt } from '../../assistant/evidence/evidence-render';
import { gatherDecisionEvidence } from '../../assistant/evidence/gather-decision-evidence';
import {
  loadLessons,
  wrapLessonsForPrompt,
  wrapQuestionBodyForPrompt,
} from '../../assistant/lessons-source';
import { loadOperationalFacts } from '../../assistant/operational-facts-source';
import {
  parseQuestionOptionsBlock,
  type ParsedQuestionBlock,
} from '../../workflow/question-options-parser';
import type { TransitionRow } from '../answer-records/answer-record-collect';
import { questionKindOf } from '../answer-records/answer-record-group';
import { categorizeQuestion, categorizeRecord } from '../answer-records/question-category';
import { questionNeedsHuman } from '../decision-inbox-question';
import type { ShadowAnswerDeps } from './shadow-answer';
import {
  SHADOW_BODY_MAX_CHARS,
  SHADOW_TEXT_MAX_CHARS,
  type ShadowRow,
  type ShadowVariant,
} from './shadow-types';

const FREE_TEXT_PROMPT = [
  'あなたは開発タスクの監督「ラピ」です。担当の質問への回答案を日本語で書きます。',
  '回答と、そう判断した理由を短く書く。分からないことは分からないと書く。',
].join('\n');

/** Hex SHA-256 of a question text. */
export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const variantOf = (a: RapiAnswer): ShadowVariant => ({
  outcome: a.outcome,
  reason: a.reason ?? null,
  selections: a.selections,
  text: a.decisionText.slice(0, SHADOW_TEXT_MAX_CHARS),
  ...(a.invalidChoice ? { invalidChoice: a.invalidChoice } : {}),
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
  let raw: string;
  let text: string;
  try {
    raw = await chooser({ systemPrompt: FREE_TEXT_PROMPT, prompt });
    // Inside the try: a response without text is a model failure, not a crash.
    text = raw.trim();
  } catch {
    return escalate('model_unavailable');
  }
  if (!text) {
    return { ...escalate('invalid_choice'), invalidChoice: invalidChoiceOf('empty_output', raw) };
  }
  return {
    outcome: 'answered',
    reason: null,
    selections: [],
    text: text.slice(0, SHADOW_TEXT_MAX_CHARS),
  };
}

/**
 * Settle a choice draft against the recommendations (task 1934) and record what was
 * done. Escalations and drafts without a block are returned as they are.
 */
function settled(
  answer: RapiAnswer,
  block: ParsedQuestionBlock | null,
  factsUnavailable: string | null,
): ShadowVariant {
  const base = variantOf(answer);
  const withNote = factsUnavailable
    ? { ...base, operationalFactsUnavailable: factsUnavailable }
    : base;
  if (answer.outcome !== 'answered' || !block) return withNote;
  const r = settleDraftAgainstRecommendation({ block, selections: answer.selections });
  const replaced = r.replacements.map((x) => `${x.questionId}: ${x.fromKey} → ${x.toKey}`);
  return {
    ...withNote,
    selections: r.selections,
    ...(replaced.length > 0
      ? {
          text: `${base.text}\n推奨に置き換え（出どころなし）: ${replaced.join(', ')}`.slice(
            0,
            SHADOW_TEXT_MAX_CHARS,
          ),
        }
      : {}),
    ...(r.sources.length > 0 ? { deviationSources: r.sources } : {}),
    ...(r.replacements.length > 0 ? { deviationReplacements: r.replacements } : {}),
  };
}

async function draft(
  input: DraftInput,
  freeText: boolean,
  deps: ShadowAnswerDeps,
  facts: { guard: ShadowGuard; unavailable: string | null } | null,
): Promise<ShadowVariant> {
  if (freeText || !facts) return draftFreeText(input, deps);
  return settled(
    await answerQuestionWithEvidence({
      shadowGuard: facts.guard,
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
    input.block,
    facts.unavailable,
  );
}

/** The row fields made from the question text. */
export type ShadowDraft = Pick<
  ShadowRow,
  'questionSha256' | 'questionIds' | 'category' | 'freeText' | 'needsHuman' | 'bodyTruncated'
> & { variants: NonNullable<ShadowRow['variants']>; questionSha256: string };

/** What one pause is drafted from; nothing else of the task is read. */
export interface ShadowDraftSource {
  content: string;
  taskId: number;
  themeId: number | null;
  /** Its time is the cut-off of the knowledge search. */
  pause: TransitionRow;
}

/**
 * Draft both variants of one question text.
 *
 * @param source - Question text, scope and pause. / 質問の本文と停止
 * @param deps - Replacements. / 差し替え
 * @param giveUpOn - Escalation reasons that abandon the draft. / 打ち切る理由
 * @returns The row fields, or null when abandoned. / 行の項目、打ち切りなら null
 */
export async function draftShadow(
  source: ShadowDraftSource,
  deps: ShadowAnswerDeps,
  giveUpOn: ReadonlySet<string> = new Set(),
): Promise<ShadowDraft | null> {
  const { content, taskId, themeId, pause } = source;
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
  const input = { content, taskId, themeId, asOf: pause.createdAt, block, questionKind };
  // NOTE: read once for both drafts; unreadable facts leave the draft with its old material.
  const loaded = freeText ? null : await loadOperationalFacts(deps.factsReader);
  const facts = loaded
    ? {
        guard: { facts: loaded.status === 'ok' ? loaded.text : null },
        unavailable: loaded.status === 'ok' ? null : loaded.reason,
      }
    : null;
  const abandoned = (v: ShadowVariant) => v.reason !== null && giveUpOn.has(v.reason);
  const withKnowledge = await draft({ ...input, useKnowledge: true }, freeText, deps, facts);
  if (abandoned(withKnowledge)) return null;
  const withoutKnowledge = await draft({ ...input, useKnowledge: false }, freeText, deps, facts);
  if (abandoned(withoutKnowledge)) return null;
  return {
    questionSha256: sha256(content),
    questionIds: block?.questions.map((q) => q.id) ?? [],
    category: categorizeRecord(categories, questionKind),
    freeText,
    needsHuman: questionNeedsHuman(content),
    bodyTruncated: questionSearchText(content).length > SHADOW_BODY_MAX_CHARS,
    variants: { withKnowledge, withoutKnowledge },
  };
}
