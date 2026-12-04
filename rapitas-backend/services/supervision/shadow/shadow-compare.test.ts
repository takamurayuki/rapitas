/**
 * shadow-compare.test
 *
 * The verdict rules of one shadow answer, the per-kind rate over the latest 20
 * judged pauses, the delegation boundaries and the knowledge comparison.
 */
import { describe, expect, test } from 'bun:test';
import type { AnswerOutcome, AnswerRecord } from '../answer-records/answer-record-types';
import { judgeVariant, summarizeShadow } from './shadow-compare';
import type { ShadowRow, ShadowVariant, VerdictValue } from './shadow-types';

const variant = (keys: string[], over: Partial<ShadowVariant> = {}): ShadowVariant => ({
  outcome: 'answered',
  reason: null,
  selections: keys.map((selectedKey, i) => ({ questionId: `Q${i + 1}`, selectedKey, reason: '' })),
  text: '',
  ...over,
});
const record = (keys: (string | null)[] | null) =>
  ({
    questions: keys && keys.map((selectedKey, i) => ({ id: `Q${i + 1}`, selectedKey })),
  }) as unknown as AnswerRecord;
const base = { freeText: false, bodyTruncated: false, questionIds: ['Q1', 'Q2'] };

describe('judgeVariant', () => {
  const escalated = variant([], { outcome: 'escalate', reason: 'model_unavailable' });
  test.each([
    ['all keys equal', base, variant(['A', 'B']), record(['A', 'B']), 'match', null],
    ['one key differs', base, variant(['A', 'A']), record(['A', 'B']), 'mismatch', null],
    ['an escalation', base, escalated, record(['A', 'B']), 'mismatch', 'escalated'],
    ['an escalation, unreadable answer', base, escalated, record(null), 'mismatch', 'escalated'],
    [
      'free text, even when escalated',
      { ...base, freeText: true },
      escalated,
      record(null),
      'indeterminate',
      'free_text',
    ],
    [
      'a cut body',
      { ...base, bodyTruncated: true },
      variant(['A', 'B']),
      record(['A', 'B']),
      'indeterminate',
      'body_truncated',
    ],
    [
      'other question ids',
      base,
      variant(['A', 'B']),
      record(['A']),
      'indeterminate',
      'question_changed',
    ],
    [
      'unreadable questions',
      base,
      variant(['A', 'B']),
      record(null),
      'indeterminate',
      'answer_unreadable',
    ],
    [
      'a key not recovered',
      base,
      variant(['A', 'B']),
      record(['A', null]),
      'indeterminate',
      'answer_unreadable',
    ],
  ] as const)('%s', (_n, row, v, rec, verdict, reason) => {
    expect(judgeVariant({ ...row, questionIds: [...row.questionIds] }, v, rec)).toEqual({
      verdict,
      reason,
    });
  });
});

const at = (i: number) => new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString();
function row(i: number, withK: VerdictValue, over: Partial<ShadowRow> = {}): ShadowRow {
  return {
    version: 1,
    key: `pause:${i}`,
    taskId: i,
    pauseTransitionId: i,
    pausedAt: at(i),
    state: 'judged',
    questionSha256: 'x',
    questionIds: ['Q1'],
    category: 'design_choice',
    freeText: false,
    needsHuman: false,
    bodyTruncated: false,
    variants: { withKnowledge: variant(['A']), withoutKnowledge: variant(['A']) },
    verdicts: {
      withKnowledge: { verdict: withK, reason: null },
      withoutKnowledge: { verdict: 'indeterminate', reason: null },
    },
    closedReason: null,
    answeredAt: at(i),
    judgedAt: at(i),
    ...over,
  };
}
const good: AnswerOutcome = {
  reQuestioned: false,
  bounceCount: 0,
  completed: true,
  observedAt: at(0),
};
/** `matches` matching rows and `misses` mismatching ones, with a good outcome for each. */
function history(matches: number, misses: number, outcome: Partial<AnswerOutcome> = {}) {
  const rows = [
    ...Array.from({ length: matches }, (_, i) => row(i + 1, 'match')),
    ...Array.from({ length: misses }, (_, i) => row(100 + i, 'mismatch')),
  ];
  const outcomes = new Map(rows.map((r) => [r.key, { ...good, ...outcome }]));
  return { rows, outcomes };
}
const kind = (h: ReturnType<typeof history>, name = 'design_choice') =>
  summarizeShadow(h.rows, h.outcomes).categories.find((c) => c.category === name)!;

describe('summarizeShadow delegation', () => {
  test.each([
    ['19 matches', 19, 0, false, 'too_few'],
    ['18 of 20', 18, 2, true, null],
    ['17 of 20', 17, 3, false, 'low_rate'],
    ['20 of 20', 20, 0, true, null],
  ] as const)('%s', (_n, m, x, delegable, blocker) => {
    expect(kind(history(m, x))).toMatchObject({
      matches: m,
      total: m + x,
      delegable,
      blocker,
    });
  });

  test.each([
    ['asked again', { reQuestioned: true }],
    ['bounced', { bounceCount: 1 }],
    ['re-question unknown', { reQuestioned: null }],
    ['bounce count unknown', { bounceCount: null }],
  ])('a miss that was %s blocks delegation', (_n, outcome) => {
    expect(kind(history(19, 1, outcome))).toMatchObject({
      delegable: false,
      blocker: 'bad_outcome',
    });
  });

  test('a miss with no record at all is a bad outcome', () => {
    const h = history(19, 1);
    h.outcomes.clear();
    expect(kind(h)).toMatchObject({ delegable: false, blocker: 'bad_outcome' });
  });

  test('only the latest 20 count: older misses fall out of the window', () => {
    const rows = [
      ...[1, 2, 3, 4, 5].map((i) => row(i, 'mismatch')),
      ...Array.from({ length: 20 }, (_, i) => row(10 + i, 'match')),
    ];
    expect(summarizeShadow(rows, new Map()).categories).toContainEqual(
      expect.objectContaining({ matches: 20, total: 20, delegable: true }),
    );
  });

  test('needsHuman and indeterminate rows stay out of the window', () => {
    const h = history(19, 0);
    h.rows.push(row(200, 'match', { needsHuman: true }), row(201, 'indeterminate'));
    const s = summarizeShadow(h.rows, h.outcomes);
    expect(kind(h)).toMatchObject({ total: 19, delegable: false });
    expect(s.counts).toMatchObject({ judged: 21, needsHuman: 1, indeterminate: 1 });
  });

  test.each(['mixed', 'other', 'unknown'] as const)('%s is never delegated', (category) => {
    const rows = Array.from({ length: 20 }, (_, i) => row(i + 1, 'match', { category }));
    expect(
      summarizeShadow(rows, new Map()).categories.find((c) => c.category === category),
    ).toMatchObject({ delegable: false, blocker: 'excluded_kind' });
  });

  test('unreadable stored rows block every kind', () => {
    const h = history(20, 0);
    expect(summarizeShadow(h.rows, h.outcomes, 1).categories[1]).toMatchObject({
      category: 'design_choice',
      delegable: false,
      blocker: 'unreadable_rows',
    });
  });
});

describe('summarizeShadow counts', () => {
  test('no rows: the three delegation kinds are listed with zero', () => {
    const s = summarizeShadow([], new Map());
    expect(s.categories.map((c) => c.category)).toEqual([
      'criteria_adoption',
      'design_choice',
      'purpose_free_text',
    ]);
    expect(s.knowledge).toEqual({
      withKnowledge: { matches: 0, total: 0 },
      withoutKnowledge: { matches: 0, total: 0 },
    });
  });

  test('states and escalation reasons are counted', () => {
    const esc = variant([], { outcome: 'escalate', reason: 'model_unavailable' });
    const s = summarizeShadow(
      [
        row(1, 'mismatch', { variants: { withKnowledge: esc, withoutKnowledge: esc } }),
        row(2, 'match', { state: 'pending', verdicts: null }),
        row(3, 'match', { state: 'missed', variants: null, verdicts: null }),
        row(4, 'match', { state: 'closed', verdicts: null }),
      ],
      new Map(),
    );
    expect(s.counts).toMatchObject({ judged: 1, pending: 1, missed: 1, closed: 1 });
    expect(s.escalations).toEqual({ model_unavailable: 2 });
    expect(s.knowledge.withKnowledge).toEqual({ matches: 0, total: 1 });
  });
});
