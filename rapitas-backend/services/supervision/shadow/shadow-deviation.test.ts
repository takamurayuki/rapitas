/**
 * shadow-deviation.test
 *
 * The kind of each question of a judged shadow answer: who moved off the
 * recommended option. Pins the boundary table row by row and that the verdict
 * of the whole question stays what judgeVariant says.
 */
import { describe, expect, test } from 'bun:test';
import type { AnswerRecord } from '../answer-records/answer-record-types';
import { deviationsOf } from './shadow-deviation';
import { judgeVariant, judgedRow } from './shadow-compare';
import type { ShadowRow, ShadowVariant, ShadowVerdict } from './shadow-types';

const variant = (keys: string[], over: Partial<ShadowVariant> = {}): ShadowVariant => ({
  outcome: 'answered',
  reason: null,
  selections: keys.map((selectedKey, i) => ({ questionId: `Q${i + 1}`, selectedKey, reason: '' })),
  text: '',
  ...over,
});
/** One entry per question: [actual, recommended]. */
const record = (qs: [string | null, string | null][]) =>
  ({
    questions: qs.map(([selectedKey, recommended], i) => ({
      id: `Q${i + 1}`,
      selectedKey,
      recommended,
    })),
  }) as unknown as AnswerRecord;
const decided = (verdict: ShadowVerdict['verdict']): ShadowVerdict => ({ verdict, reason: null });
const kinds = (v: ShadowVariant, verdict: ShadowVerdict['verdict'], r: AnswerRecord) =>
  deviationsOf(v, decided(verdict), r)?.map((d) => d.kind);

describe('deviationsOf', () => {
  test('deviationsOf: ラピ=推奨・実際≠推奨', () => {
    expect(deviationsOf(variant(['A']), decided('mismatch'), record([['B', 'A']]))).toEqual([
      { questionId: 'Q1', rapi: 'A', actual: 'B', recommended: 'A', kind: 'operator_deviated' },
    ]);
  });
  test('deviationsOf: ラピ≠推奨・実際=推奨', () => {
    expect(deviationsOf(variant(['B']), decided('mismatch'), record([['A', 'A']]))).toEqual([
      { questionId: 'Q1', rapi: 'B', actual: 'A', recommended: 'A', kind: 'rapi_deviated' },
    ]);
  });
  test('deviationsOf: 両方が推奨から外れた', () => {
    expect(kinds(variant(['B']), 'mismatch', record([['C', 'A']]))).toEqual(['both_deviated']);
  });
  test('deviationsOf: ラピ=実際', () => {
    expect(kinds(variant(['A']), 'match', record([['A', 'A']]))).toEqual(['match']);
    // Agreement stays agreement whether or not a recommendation exists.
    expect(kinds(variant(['B']), 'match', record([['B', 'A']]))).toEqual(['match']);
    expect(kinds(variant(['B']), 'match', record([['B', null]]))).toEqual(['match']);
  });
  test('deviationsOf: 推奨が無い問い', () => {
    expect(kinds(variant(['A']), 'mismatch', record([['B', null]]))).toEqual(['no_recommendation']);
    // A missing `recommended` (older record shape) is the same as none.
    const legacy = { questions: [{ id: 'Q1', selectedKey: 'B' }] } as unknown as AnswerRecord;
    expect(kinds(variant(['A']), 'mismatch', legacy)).toEqual(['no_recommendation']);
  });
  test('deviationsOf: 複数の問い', () => {
    const r = record([
      ['A', 'A'],
      ['B', 'A'],
      ['C', 'A'],
    ]);
    const v = variant(['A', 'A', 'B']);
    const row = { freeText: false, bodyTruncated: false, questionIds: ['Q1', 'Q2', 'Q3'] };
    // The verdict of the whole question is unchanged: one difference is a mismatch.
    const verdict = judgeVariant(row, v, r);
    expect(verdict.verdict).toBe('mismatch');
    expect(deviationsOf(v, verdict, r)?.map((d) => [d.questionId, d.kind])).toEqual([
      ['Q1', 'match'],
      ['Q2', 'operator_deviated'],
      ['Q3', 'both_deviated'],
    ]);
  });
  test('deviationsOf: 回付', () => {
    const escalated = variant([], { outcome: 'escalate', reason: 'model_unavailable' });
    const verdict: ShadowVerdict = { verdict: 'mismatch', reason: 'escalated' };
    expect(deviationsOf(escalated, verdict, record([['A', 'A']]))).toEqual([
      { questionId: 'Q1', rapi: null, actual: 'A', recommended: 'A', kind: 'rapi_deviated' },
    ]);
    expect(deviationsOf(escalated, verdict, record([['B', 'A']]))?.[0]?.kind).toBe('both_deviated');
    expect(deviationsOf(escalated, verdict, record([['B', null]]))?.[0]?.kind).toBe(
      'no_recommendation',
    );
  });
  test('deviationsOf: indeterminate', () => {
    expect(deviationsOf(variant(['A']), decided('indeterminate'), record([['A', 'A']]))).toBe(
      undefined,
    );
  });
  test('deviationsOf: 答えが読めない問いは記録しない', () => {
    expect(deviationsOf(variant(['A']), decided('mismatch'), record([[null, 'A']]))).toEqual([]);
  });
});

describe('judgedRow', () => {
  test('judgedRow: 片方の回答案だけ判定できなくても、もう片方の種類は残る', () => {
    const row = { freeText: false, bodyTruncated: false, questionIds: ['Q1'] } as ShadowRow;
    const done = judgedRow(
      row,
      { withKnowledge: variant(['A']), withoutKnowledge: variant([], { outcome: 'escalate' }) },
      { ...record([['B', 'A']]), answeredAt: '2026-12-01T00:00:00.000Z' },
      new Date(0),
    );
    expect(done.deviations?.withKnowledge.map((d) => d.kind)).toEqual(['operator_deviated']);
    expect(done.deviations?.withoutKnowledge.map((d) => d.kind)).toEqual(['both_deviated']);
  });
  test('judgedRow: 草案の選択が rapi として記録される', () => {
    const row = { freeText: false, bodyTruncated: false, questionIds: ['Q1'] } as ShadowRow;
    const v = variant(['A']);
    const done = judgedRow(
      row,
      { withKnowledge: v, withoutKnowledge: v },
      { ...record([['B', 'A']]), answeredAt: null as unknown as string },
      new Date(0),
    );
    expect(done.deviations?.withKnowledge[0]).toMatchObject({
      rapi: 'A',
      kind: 'operator_deviated',
    });
  });
});
