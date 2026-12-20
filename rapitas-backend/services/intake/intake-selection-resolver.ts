/**
 * Intake Selection Resolver
 *
 * Turns the option keys a person picked on an intake question into the option
 * labels, grouped by the spec field each question asks about (goals /
 * constraints / acceptanceCriteria). Keys are looked up in the question's
 * `json:options` block only; the question prose is never parsed for them.
 * Not responsible for writing the labels into the task.
 */
import { ValidationError } from '../../middleware/error-handler';
import { createLogger } from '../../config/logger';
import { parseQuestionOptionsBlock } from '../workflow/question-options-parser';
import { matchQuestionSelections } from '../workflow/question-answer-routing';
import { readWorkflowFile } from '../workflow/workflow-file-utils';
import { specFieldLabel, type SpecField } from './spec-quality-checker';
import { INTAKE_QUESTION_PREFIX } from './intake-question-template';

/** One answered question's pick. */
export interface IntakeSelectionInput {
  questionId: string;
  selectedKey: string | null;
}

/** Option labels chosen per spec field; a field with no pick is absent. / 欄ごとの選択文言 */
export type IntakeSelectedFields = Partial<Record<SpecField, string[]>>;

const log = createLogger('intake-selection-resolver');

const FIELDS: SpecField[] = ['goals', 'constraints', 'acceptanceCriteria'];

/** Spec field a `## 質問N: <label>` heading asks about, keyed by N. */
function fieldsByQuestionNumber(content: string): Map<number, SpecField> {
  const out = new Map<number, SpecField>();
  const re = new RegExp(`^${INTAKE_QUESTION_PREFIX}(\\d+):\\s*(.+?)\\s*$`, 'gm');
  for (const m of content.matchAll(re)) {
    const field = FIELDS.find((f) => specFieldLabel(f) === m[2]);
    if (field) out.set(Number(m[1]), field);
  }
  return out;
}

/**
 * Resolve picked keys to option labels per spec field.
 *
 * A question without a `json:options` block (one saved before the block was
 * always emitted) and an empty or all-null pick resolve to nothing, so the
 * caller falls back to its free-text behaviour.
 *
 * @param content - question.md body, or null. / question.md 本文
 * @param selections - Picks sent with the answer. / 回答に付いた選択
 * @returns Chosen labels by field. / 欄ごとの選択文言
 * @throws {ValidationError} A questionId or key the block does not have. / 存在しない質問IDまたはkey
 */
export function resolveIntakeSelections(
  content: string | null,
  selections: IntakeSelectionInput[] | undefined,
): IntakeSelectedFields {
  const picks = (selections ?? []).filter((s) => s.selectedKey !== null);
  if (picks.length === 0) return {};
  if (!content || !parseQuestionOptionsBlock(content)) {
    // NOTE: A question saved before the block was always emitted has no keys to resolve.
    log.warn({ picks: picks.length }, '[intake-selection] No json:options; selections ignored');
    return {};
  }
  const selected = matchQuestionSelections(content, picks);
  // matchQuestionSelections drops what it cannot match; an answer that names a missing
  // question or key is refused instead of being half-applied.
  if (selected.length !== picks.length) {
    throw new ValidationError('選択の質問IDまたは選択肢が、質問にありません。');
  }
  const fieldOf = fieldsByQuestionNumber(content);
  const out: IntakeSelectedFields = {};
  for (const { question, option } of selected) {
    const n = /^Q(\d+)$/.exec(question.id);
    const field = n ? fieldOf.get(Number(n[1])) : undefined;
    if (!field) continue;
    const list = out[field] ?? [];
    if (!list.includes(option.label)) list.push(option.label);
    out[field] = list;
  }
  return out;
}

/**
 * Read the pending question.md and resolve the picks against it.
 *
 * Called before the answer slot is claimed, so a refused pick changes nothing; the result is
 * passed on so the same read decides the write (a re-issued question cannot swap keys in between).
 *
 * @param taskId - Task being answered. / 対象タスク
 * @param selections - Picks sent with the answer. / 回答に付いた選択
 * @returns Chosen labels by field. / 欄ごとの選択文言
 * @throws {ValidationError} An unknown question id or key. / 不正な質問IDまたはkey
 */
export async function resolveTaskSelections(
  taskId: number,
  selections: IntakeSelectionInput[] | undefined,
): Promise<IntakeSelectedFields> {
  if (!selections?.length) return {};
  return resolveIntakeSelections(await readWorkflowFile(taskId, 'question'), selections);
}
