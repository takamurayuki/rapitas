/**
 * question-category
 *
 * Decides the kind of an answered question (criteria adoption, a design choice
 * with a recommendation, a free-text purpose question, or other) and of the
 * whole answer record. Pure; the delegation stages are cut along these kinds.
 */
import { CRITERIA_QUESTION_ID } from '../../workflow/research-criteria-question';
import {
  DESIGN_QUESTION_PREFIX,
  SPLIT_QUESTION_ID,
} from '../../workflow/task-fit/task-fit-question';
import { PLAN_DECISION_QUESTION_ID } from '../../workflow/plan-decision/plan-decision-causes';
import { FILE_SPLIT_CAUSES } from '../../workflow/task-fit/file-split/file-split-causes';
import type { QuestionCategory, RecordCategory } from './answer-record-types';

// NOTE: Same value as FILE_SPLIT_QUESTION_ID in file-split-question.ts; not imported
// because that module loads prisma and the lifecycle lock (asserted in the collect test).
export const FILE_SPLIT_QUESTION_ID = 'file_split';
const CRITERIA_PAUSE = 'criteria_review_question';
const OTHER_IDS = new Set([SPLIT_QUESTION_ID, FILE_SPLIT_QUESTION_ID, PLAN_DECISION_QUESTION_ID]);
const OTHER_PAUSES = new Set(['self_check_question', FILE_SPLIT_CAUSES.question]);

/** What one question's kind is decided from. */
export interface CategorizeQuestionInput {
  questionId: string;
  /** Cause of the `awaiting_question` transition; null when no pause was found. */
  pauseCause: string | null;
  questionKind: string | null;
  optionCount: number;
  /** Recommended key; null or '' when none. */
  recommended: string | null;
}

/**
 * The kind of one question. Rows are evaluated top-down; the first match wins.
 *
 * @param input - The question and its pause. / 質問と停止の情報
 * @returns The question's kind. / 質問の種類
 */
export function categorizeQuestion(input: CategorizeQuestionInput): QuestionCategory {
  const { questionId: id, pauseCause, questionKind, optionCount } = input;
  const recommended = input.recommended ? input.recommended : null;
  const designId = id.startsWith(DESIGN_QUESTION_PREFIX);
  if (
    id === CRITERIA_QUESTION_ID ||
    (pauseCause === CRITERIA_PAUSE && !designId && id !== SPLIT_QUESTION_ID)
  ) {
    return 'criteria_adoption';
  }
  if (OTHER_IDS.has(id) || (pauseCause !== null && OTHER_PAUSES.has(pauseCause))) return 'other';
  if (designId || (optionCount >= 2 && recommended !== null)) return 'design_choice';
  if (questionKind === 'spec_change' && (optionCount === 0 || recommended === null)) {
    return 'purpose_free_text';
  }
  return 'unknown';
}

/**
 * The kind of a whole record from its questions' kinds.
 *
 * @param categories - Kind of each question; empty when none could be read. / 各質問の種類
 * @param questionKind - The pause's question kind. / 質問の kind
 * @returns One kind, `mixed`, or the fallback for a record without questions. / 記録の種類
 */
export function categorizeRecord(
  categories: QuestionCategory[],
  questionKind: string | null,
): RecordCategory {
  const distinct = [...new Set(categories)];
  if (distinct.length === 1) return distinct[0];
  if (distinct.length > 1) return 'mixed';
  return questionKind === 'spec_change' ? 'purpose_free_text' : 'unknown';
}
