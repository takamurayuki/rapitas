/**
 * question-criteria-changes.test
 *
 * Reading `criteriaChanges`, matching `from` against the current criteria and
 * deciding whether an unattended answer may adopt (tasks 2059, 2065).
 */
import { describe, expect, test } from 'bun:test';
import {
  hasCriteriaChanges,
  judgeCriteriaAutoAdopt,
  planCriteriaChanges,
} from './question-criteria-changes';
import { parseQuestionOptionsBlock, type ParsedQuestionOption } from './question-options-parser';

const parse = (option: Record<string, unknown>): ParsedQuestionOption => {
  const block = {
    questions: [{ id: 'Q1', summary: 's', options: [{ key: 'A', label: 'a', ...option }] }],
  };
  return parseQuestionOptionsBlock(`\`\`\`json:options\n${JSON.stringify(block)}\n\`\`\``)!
    .questions[0].options[0];
};
const changing = (...pairs: [string, string][]) =>
  parse({ criteriaChanges: pairs.map(([from, to]) => ({ from, to })) });

describe('criteriaChanges の解析', () => {
  test('有効な形を読む', () => {
    const option = changing(['一覧を出す', '一覧を日付順に出す']);
    expect(option.criteriaChanges).toEqual([{ from: '一覧を出す', to: '一覧を日付順に出す' }]);
    expect(option.criteriaChangesInvalid).toBeUndefined();
    expect(hasCriteriaChanges(option)).toBe(true);
  });

  test('項目が無い選択肢は対象外', () => {
    const option = parse({});
    expect(option.criteriaChanges).toBeUndefined();
    expect(option.criteriaChangesInvalid).toBeUndefined();
    expect(hasCriteriaChanges(option)).toBe(false);
  });

  test.each([
    ['空配列', []],
    ['null', null],
    ['文字列', 'x'],
    ['空の from', [{ from: '', to: 'b' }]],
    ['空白だけの to', [{ from: 'a', to: '  ' }]],
    ['欠けた to', [{ from: 'a' }]],
    ['null の要素', [null]],
    [
      '同じ from の重複',
      [
        { from: 'a', to: 'b' },
        { from: 'a', to: 'c' },
      ],
    ],
  ])('不正な形を invalid にする: %s', (_, criteriaChanges) => {
    const option = parse({ criteriaChanges });
    expect(option.criteriaChangesInvalid).toBe(true);
    expect(option.criteriaChanges).toBeUndefined();
    expect(hasCriteriaChanges(option)).toBe(true);
    expect(planCriteriaChanges([option], ['a'])).toMatchObject({
      kind: 'fail',
      reason: 'invalid_shape',
    });
    expect(judgeCriteriaAutoAdopt([option])).toBe(false);
  });
});

describe('planCriteriaChanges', () => {
  test('項目の無い選択肢だけなら何もしない', () => {
    expect(planCriteriaChanges([parse({})], ['a'])).toEqual({ kind: 'none' });
    expect(planCriteriaChanges([], [])).toEqual({ kind: 'none' });
  });

  test('条件が空なら欠落', () => {
    expect(planCriteriaChanges([changing(['a', 'b'])], [])).toEqual({
      kind: 'fail',
      reason: 'from_not_found',
      missing: ['a'],
    });
  });

  test('1件と全件の置き換え', () => {
    expect(planCriteriaChanges([changing(['b', 'B'])], ['a', 'b', 'c'])).toMatchObject({
      kind: 'apply',
      next: ['a', 'B', 'c'],
    });
    expect(planCriteriaChanges([changing(['a', 'A'], ['b', 'B'])], ['a', 'b'])).toMatchObject({
      kind: 'apply',
      next: ['A', 'B'],
      changes: [
        { from: 'a', to: 'A' },
        { from: 'b', to: 'B' },
      ],
    });
  });

  test('連鎖しても二重に置き換えない', () => {
    expect(planCriteriaChanges([changing(['a', 'b'], ['b', 'c'])], ['a', 'b'])).toMatchObject({
      next: ['b', 'c'],
    });
  });

  test('衝突と一部欠落は全件不変', () => {
    expect(planCriteriaChanges([changing(['a', 'x']), changing(['a', 'y'])], ['a'])).toMatchObject({
      kind: 'fail',
      reason: 'conflicting_changes',
    });
    expect(planCriteriaChanges([changing(['a', 'x'], ['z', 'y'])], ['a'])).toEqual({
      kind: 'fail',
      reason: 'from_not_found',
      missing: ['z'],
    });
  });

  test('複数の質問が同じ置き換えを持つときは1件にまとめる', () => {
    const plan = planCriteriaChanges([changing(['a', 'x']), changing(['a', 'x'])], ['a']);
    expect(plan).toMatchObject({ kind: 'apply', changes: [{ from: 'a', to: 'x' }] });
  });

  test.each([
    ['全角', 'ＡＰＩ', 'API'],
    ['大小', 'Api', 'API'],
  ])('字が違えば一致させない: %s', (_, from, current) => {
    expect(planCriteriaChanges([changing([from, 'x'])], [current])).toMatchObject({
      reason: 'from_not_found',
    });
  });

  test('from の余分な空白は欠落', () => {
    expect(planCriteriaChanges([changing([' a ', 'x'])], ['a'])).toMatchObject({
      reason: 'from_not_found',
    });
  });
});

describe('judgeCriteriaAutoAdopt', () => {
  test('from が在っても criteriaChanges の推奨は採用しない', () => {
    expect(judgeCriteriaAutoAdopt([changing(['a', 'b'])])).toBe(false);
    expect(judgeCriteriaAutoAdopt([parse({}), changing(['a', 'b'])])).toBe(false);
  });

  test('planImpact が criteria で criteriaChanges が無ければ採用しない', () => {
    expect(judgeCriteriaAutoAdopt([parse({ planImpact: 'criteria' })])).toBe(false);
  });

  test('印も criteriaChanges も無い推奨は採用できる', () => {
    expect(judgeCriteriaAutoAdopt([parse({ planImpact: 'none' }), parse({})])).toBe(true);
    expect(judgeCriteriaAutoAdopt([])).toBe(true);
  });
});
