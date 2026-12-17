/**
 * choice-format
 *
 * The output format ラピ's model is told to use for a choice question, and the
 * reader of that output, with the reason when it cannot be read. Kept together
 * because the instruction and the reader change together. Pure; NOT responsible
 * for calling the model or storing anything.
 *
 * After changing the instruction or the reader, measure it on the past
 * `invalid_choice` shadow drafts (read only; the DB settings are in the script's
 * header): `bun scripts/compare-shadow-invalid-choice.ts --dry-run`, then
 * without `--dry-run`, from rapitas-backend/.
 */
import type { ParsedQuestionBlock } from '../../workflow/question-options-parser';
import { buildDeviationProcedureSection, type ShadowGuard } from './recommendation-guard';

/** Stored length of an unreadable model output. */
export const INVALID_OUTPUT_MAX_CHARS = 2_000;

/** One chosen option. */
export interface ChoiceSelection {
  questionId: string;
  selectedKey: string;
  reason: string;
  /**
   * Raw `source` the model gave for leaving the recommendation (shadow drafts only);
   * unchecked here, settled by recommendation-guard.
   */
  source?: unknown;
}

/** Why a model output could not be used as an answer. */
export type InvalidChoiceKind =
  | 'no_json'
  | 'json_parse_error'
  | 'selections_not_array'
  | 'question_id_mismatch'
  | 'partial_answer'
  | 'missing_key'
  | 'unknown_key'
  | 'conflicting_json'
  | 'empty_output';

/** What is kept of an output that was escalated as `invalid_choice`. */
export interface InvalidChoice {
  kind: InvalidChoiceKind;
  /** Head of the raw output, at most {@link INVALID_OUTPUT_MAX_CHARS}. */
  rawHead: string;
}

export type ParsedChoices = { selections: ChoiceSelection[] } | { failure: InvalidChoiceKind };

/**
 * The record of an unreadable output.
 *
 * @param kind - Why it was refused. / 読めなかった理由
 * @param raw - The model output. / モデルの生の出力
 * @returns Reason and bounded head. / 理由と出力の先頭
 */
export function invalidChoiceOf(kind: InvalidChoiceKind, raw: string): InvalidChoice {
  return { kind, rawHead: raw.slice(0, INVALID_OUTPUT_MAX_CHARS) };
}

/**
 * The system prompt of a choice question, listing the real ids and keys.
 *
 * @param block - Parsed options block. / 選択肢のブロック
 * @param guard - Shadow drafts only: adds the departure procedure and facts. / 影の下書きだけ
 * @returns The instruction. / 指示
 */
export function buildSystemPrompt(block: ParsedQuestionBlock, guard?: ShadowGuard): string {
  const allowed = block.questions.map(
    (q) =>
      `- questionId ${JSON.stringify(q.id)}: selectedKey は ${q.options.map((o) => JSON.stringify(o.key)).join(' | ')}`,
  );
  return [
    'あなたは開発タスクの監督「ラピ」です。question.md の各質問に対し、選択肢の key を1つ選びます。',
    '出力は JSON オブジェクト1個だけ。前置き、後書き、コードブロックは付けない。',
    // NOTE: placeholders, not a real id and key, so the example never biases the pick.
    '形式: {"selections":[{"questionId":"<questionId>","selectedKey":"<key>","reason":"1〜2文","refs":["K-12"]}]}',
    '全問に1件ずつ答え、questionId と selectedKey は次の引用符の中の文字をそのまま写す。',
    ...allowed,
    '根拠に使った過去の記録の番号を refs に入れ、使わなかったら空配列にする。',
    ...(guard ? [buildDeviationProcedureSection(guard, block)] : []),
  ].join('\n');
}

/** Index of the brace closing the one at `start` (braces in strings ignored), or -1. */
function closingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth += 1;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

/** The outermost JSON objects of a text, in order, and whether any `{...` was unreadable. */
function jsonObjects(text: string): { objects: Record<string, unknown>[]; broken: boolean } {
  const objects: Record<string, unknown>[] = [];
  let broken = false;
  let start = text.indexOf('{');
  while (start >= 0) {
    const end = closingBrace(text, start);
    let next = start + 1;
    if (end < 0) {
      // A stray brace in the prose must not hide a later object.
      broken = true;
    } else {
      // A closed span is skipped as a whole, so an object nested in it is never taken.
      next = end + 1;
      try {
        objects.push(JSON.parse(text.slice(start, next)) as Record<string, unknown>);
      } catch {
        broken = true;
      }
    }
    start = text.indexOf('{', next);
  }
  return { objects, broken };
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;

/** Check one `selections` array: every question answered with one of its keys. */
function readSelections(list: unknown[], block: ParsedQuestionBlock): ParsedChoices {
  const entries = list.filter(isObject);
  const answers = block.questions.map((q) => entries.find((x) => x.questionId === q.id));
  if (answers.some((a) => !a)) {
    const foreign = entries.some((x) => !block.questions.some((q) => q.id === x.questionId));
    return { failure: foreign ? 'question_id_mismatch' : 'partial_answer' };
  }
  const selections: ChoiceSelection[] = [];
  for (const [i, q] of block.questions.entries()) {
    const { selectedKey: key, reason, source } = answers[i]!;
    if (typeof key !== 'string') return { failure: 'missing_key' };
    if (!q.options.some((o) => o.key === key)) return { failure: 'unknown_key' };
    selections.push({
      questionId: q.id,
      selectedKey: key,
      reason: typeof reason === 'string' ? reason.slice(0, 300) : '',
      ...(source === undefined ? {} : { source }),
    });
  }
  return { selections };
}

/**
 * Read the model output. Text around the JSON is ignored; every question must be
 * answered with one of its keys, and two answers that disagree are refused.
 *
 * @param raw - Model output. / モデルの出力
 * @param block - Parsed options block. / 選択肢のブロック
 * @returns The selections, or why they cannot be used. / 選択、または読めない理由
 */
export function parseChoices(raw: string, block: ParsedQuestionBlock): ParsedChoices {
  if (!raw.includes('{')) return { failure: 'no_json' };
  const { objects, broken } = jsonObjects(raw);
  const lists = objects.map((o) => o.selections).filter((s): s is unknown[] => Array.isArray(s));
  if (lists.length === 0) {
    const wrongShape = objects.some((o) => o.selections !== undefined);
    return { failure: !wrongShape && broken ? 'json_parse_error' : 'selections_not_array' };
  }
  const ids = new Set<unknown>(block.questions.map((q) => q.id));
  // An object naming none of the questions (a copied format example) is not an answer.
  const relevant = lists.filter((l) => l.some((x) => isObject(x) && ids.has(x.questionId)));
  if (relevant.length === 0) return readSelections(lists[0], block);
  const results = relevant.map((l) => readSelections(l, block));
  const failed = results.find((r) => 'failure' in r);
  if (failed) return failed;
  const picks = results.map((r) =>
    'selections' in r ? JSON.stringify(r.selections.map((s) => s.selectedKey)) : '',
  );
  return new Set(picks).size > 1 ? { failure: 'conflicting_json' } : results[0];
}
