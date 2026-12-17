/**
 * intake-selection-resolver.test
 *
 * Unit tests for resolving picked option keys to labels per spec field.
 */
import { describe, it, expect } from 'bun:test';
import { resolveIntakeSelections } from './intake-selection-resolver';
import { buildIntakeQuestion } from './intake-question-template';

const QUESTION = buildIntakeQuestion({
  title: 'T',
  missing: ['goals', 'constraints', 'acceptanceCriteria'],
  reasons: [],
  questions: [
    { field: 'goals', question: 'g', options: ['g1', 'g2'] },
    { field: 'constraints', question: 'c', options: ['c1', 'c2'] },
    { field: 'acceptanceCriteria', question: 'a', options: ['a1', 'a2'] },
  ],
});

describe('resolveIntakeSelections', () => {
  it('maps each pick to its field label', () => {
    expect(
      resolveIntakeSelections(QUESTION, [
        { questionId: 'Q1', selectedKey: 'B' },
        { questionId: 'Q3', selectedKey: 'A' },
      ]),
    ).toEqual({ goals: ['g2'], acceptanceCriteria: ['a1'] });
  });

  it('ignores null picks and empty selections', () => {
    expect(resolveIntakeSelections(QUESTION, [{ questionId: 'Q1', selectedKey: null }])).toEqual(
      {},
    );
    expect(resolveIntakeSelections(QUESTION, [])).toEqual({});
    expect(resolveIntakeSelections(QUESTION, undefined)).toEqual({});
  });

  it('returns nothing for a question without json:options or without content', () => {
    expect(resolveIntakeSelections('# 質問\nA?', [{ questionId: 'Q1', selectedKey: 'A' }])).toEqual(
      {},
    );
    expect(resolveIntakeSelections(null, [{ questionId: 'Q1', selectedKey: 'A' }])).toEqual({});
  });

  it('rejects an unknown key and an unknown question id', () => {
    expect(() =>
      resolveIntakeSelections(QUESTION, [{ questionId: 'Q1', selectedKey: 'Z' }]),
    ).toThrow();
    expect(() =>
      resolveIntakeSelections(QUESTION, [{ questionId: 'Q7', selectedKey: 'A' }]),
    ).toThrow();
  });

  it('does not duplicate the same label picked twice for one field', () => {
    expect(
      resolveIntakeSelections(QUESTION, [
        { questionId: 'Q1', selectedKey: 'A' },
        { questionId: 'Q1', selectedKey: 'A' },
      ]),
    ).toEqual({ goals: ['g1'] });
  });
});
