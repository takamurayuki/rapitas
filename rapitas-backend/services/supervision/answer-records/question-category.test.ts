/**
 * question-category.test
 *
 * The kind of each answered question and of the whole record, one case per row.
 * Rows are evaluated top-down in question-category.ts; each row here hits one.
 * Also the choice read back from answer text, where a named option that is
 * then set aside or corrected must not be taken as chosen.
 */
import { describe, expect, test } from 'bun:test';
import { categorizeQuestion, categorizeRecord } from './question-category';
import { restoreChoice, restoreFromInstruction } from './answer-record-selection';
import { CRITERIA_QUESTION_ID } from '../../workflow/research-criteria-question';
import {
  DESIGN_QUESTION_PREFIX,
  SPLIT_QUESTION_ID,
} from '../../workflow/task-fit/task-fit-question';
import { PLAN_DECISION_QUESTION_ID } from '../../workflow/plan-decision/plan-decision-causes';

type In = Parameters<typeof categorizeQuestion>[0];
const q = (over: Partial<In>): In => ({
  questionId: 'Q1',
  pauseCause: 'file_saved:question',
  questionKind: 'execution_continuation',
  optionCount: 2,
  recommended: 'A',
  ...over,
});

describe('categorizeQuestion', () => {
  test.each([
    ['criteria id', q({ questionId: CRITERIA_QUESTION_ID }), 'criteria_adoption'],
    [
      'criteria pause, other id',
      q({ questionId: 'x', pauseCause: 'criteria_review_question', recommended: null }),
      'criteria_adoption',
    ],
    [
      'criteria pause, design id',
      q({ questionId: `${DESIGN_QUESTION_PREFIX}d1`, pauseCause: 'criteria_review_question' }),
      'design_choice',
    ],
    [
      'criteria pause, split id',
      q({ questionId: SPLIT_QUESTION_ID, pauseCause: 'criteria_review_question' }),
      'other',
    ],
    ['file split id', q({ questionId: 'file_split' }), 'other'],
    ['plan decision id', q({ questionId: PLAN_DECISION_QUESTION_ID }), 'other'],
    ['self-check pause', q({ pauseCause: 'self_check_question' }), 'other'],
    ['file split pause', q({ pauseCause: 'task_fit_file_split_question' }), 'other'],
    [
      'design prefix without recommendation',
      q({ questionId: 'design:d2', recommended: null }),
      'design_choice',
    ],
    ['2 options with a recommendation', q({}), 'design_choice'],
    ['1 option with a recommendation', q({ optionCount: 1 }), 'unknown'],
    ['2 options, no recommendation, not spec', q({ recommended: null }), 'unknown'],
    [
      'spec change free text',
      q({ questionKind: 'spec_change', optionCount: 0, recommended: null }),
      'purpose_free_text',
    ],
    [
      'spec change with options but no recommendation',
      q({ questionKind: 'spec_change', recommended: '' }),
      'purpose_free_text',
    ],
    ['empty recommendation counts as none', q({ recommended: '' }), 'unknown'],
    ['nothing known', q({ questionKind: null, optionCount: 0, recommended: null }), 'unknown'],
  ])('%s', (_name, input, expected) => {
    expect(categorizeQuestion(input)).toBe(expected);
  });
});

describe('categorizeRecord', () => {
  test.each([
    ['one kind', ['design_choice'], 'execution_continuation', 'design_choice'],
    ['same kind twice', ['criteria_adoption', 'criteria_adoption'], null, 'criteria_adoption'],
    ['two kinds', ['criteria_adoption', 'design_choice'], null, 'mixed'],
    ['no questions, spec change', [], 'spec_change', 'purpose_free_text'],
    ['no questions, other kind', [], 'execution_continuation', 'unknown'],
    ['no questions, kind unknown', [], null, 'unknown'],
  ] as const)('%s', (_name, categories, kind, expected) => {
    expect(categorizeRecord([...categories], kind)).toBe(expected);
  });
});

// Pure selection rules; kept here so the collect test stays within 300 lines.
describe('restoring a choice from the answer text', () => {
  const stopGo = {
    id: 'Q1',
    summary: '方針',
    options: [
      { key: 'A', label: '止める' },
      { key: 'B', label: '続ける' },
      { key: 'C', label: '分けない' },
    ],
    freeTextRequired: false,
    recommended: 'A',
    recommendedReason: '',
  };
  test.each([
    ['a label then its negation, another chosen', '止める必要はない。続ける。', null],
    ['a label set aside for another', '止めるのではなく、続ける。', null],
    ['a label refused, another chosen', '続けることは認めない。止める。', null],
    ['a label rejected', '続ける案は却下します。', null],
    ['a label that is not wanted', '続けるのは不要', null],
    ['a key set aside for another', 'A ではなく B', null],
    ['a label alone', '止める', 'A'],
    ['a label with a sentence after it', '止める。理由は問題がないため', 'A'],
    ['a label with an aside', '続ける（リスクはない）', 'B'],
    ['a label that itself says no', '分けない', 'C'],
    ['a key alone', 'B', 'B'],
    ['a key with its own negative label', 'C: 分けない', 'C'],
    ['a key with a note', 'A: 推奨どおり', 'A'],
  ] as const)('%s', (_name, body, key) => {
    expect(restoreChoice(stopGo, body, false)?.key ?? null).toBe(key);
  });

  test.each([
    ['the label as written by the system', '選択: 続ける（範囲）。回答本文: なし', 'B'],
    ['a label followed by its negation', '選択: 続けるのは却下。回答本文: なし', null],
    ['a label set aside for another', '選択: 止めるではなく続ける。回答本文: なし', null],
  ] as const)('from a revision instruction: %s', (_name, instruction, key) => {
    expect(restoreFromInstruction([stopGo], instruction)?.key ?? null).toBe(key);
  });
});
