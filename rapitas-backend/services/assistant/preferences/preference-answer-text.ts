/**
 * preference-answer-text
 *
 * Picks out what the user wrote themselves in an answer: not a proxy's answer,
 * not an automatic adoption, not a menu line. Not responsible for the model.
 */
import type { AnswerRecord } from '../../supervision/answer-records/answer-record-types';

/** Own words shorter than this are a yes / no, not a reason. */
export const MIN_OWN_WORDS = 10;

const MENU_LINE = /^(選択|影響)\s*[:：]/;
const OWN_PREFIX = /^(自由入力|理由)\s*[:：]\s*/;

/**
 * The part of an answer the person typed.
 *
 * @param record - An answer record / 回答記録
 * @returns The own words, or '' when there are none (proxy, menu text only) / 本人の文
 */
export function ownWords(
  record: Pick<AnswerRecord, 'answeredBy' | 'answerText' | 'questions'>,
): string {
  if (record.answeredBy !== 'human' || !record.answerText) return '';
  const labels = new Set(
    (record.questions ?? []).flatMap((q) => q.options.map((o) => o.label.trim())),
  );
  const kept: string[] = [];
  for (const raw of record.answerText.split('\n')) {
    const line = raw.trim();
    // Headings carry the question's id and summary, which ラピ wrote.
    if (!line || line.startsWith('#') || MENU_LINE.test(line)) continue;
    const own = line.replace(OWN_PREFIX, '').trim();
    if (own && !labels.has(own)) kept.push(own);
  }
  return kept.join('\n');
}
