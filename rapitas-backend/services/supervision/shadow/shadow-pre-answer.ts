/**
 * shadow-pre-answer
 *
 * Which question.md text a missed pause may be drafted from: the one in effect
 * when the pause was made, or why it cannot be read. Pure; no I/O.
 */
import { parseQuestionOptionsBlock } from '../../workflow/question-options-parser';
import { inEffectAt } from '../answer-records/answer-record-group';
import type { QuestionVersionRow } from '../question-answer-locator';
import { ANSWER_HEADING, type PreAnswerError } from './shadow-types';

const OPTIONS_FENCE = /^```json:options/m;

/** What the text of one pause is located from. */
export interface PreAnswerInput {
  versions: QuestionVersionRow[];
  current: string | null;
  pausedAt: Date;
  firstAnswerAt: Date;
  hasNextPause: boolean;
}

/**
 * Locate the pre-answer question text. Anything not decidable is an error, never
 * a guess, so an answer cannot reach a draft.
 *
 * NOTE: Not `locateAnswers`: an intake answer archives the appended text too,
 * and that function returns it as the text before the answer.
 *
 * @param input - Versions, current file and the pause's times. / 版と停止の時刻
 * @returns The content, or why it is unreadable. / 本文、または読めない理由
 */
export function locatePreAnswer(
  input: PreAnswerInput,
): { content: string } | { error: PreAnswerError } {
  const { versions, current, pausedAt, firstAnswerAt, hasNextPause } = input;
  const eff = inEffectAt(versions, current, pausedAt);
  if (eff.error === 'answer_version_ambiguous') return { error: 'ambiguous_version' };
  const after = versions.filter((v) => v.archivedAt.getTime() > pausedAt.getTime());
  // With a next pause the current file is that pause's question.
  if (eff.content === null || (hasNextPause && after.length === 0)) return { error: 'no_version' };
  const content = eff.content;
  if (!content.trim()) return { error: 'empty' };
  if (ANSWER_HEADING.test(content)) return { error: 'answer_included' };
  if (OPTIONS_FENCE.test(content) && !parseQuestionOptionsBlock(content)) {
    return { error: 'broken_options' };
  }
  // Every text of the stop must extend the located one, else the question was rewritten.
  const later = after
    .filter((v) => v.archivedAt.getTime() <= firstAnswerAt.getTime())
    .map((v) => v.content);
  if (!hasNextPause && current !== null) later.push(current);
  if (later.some((text) => !text.startsWith(content))) return { error: 'question_replaced' };
  return { content };
}
