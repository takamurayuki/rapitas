/**
 * supervisor-shadow-deviation-scoring.test
 *
 * Counts of shadow-answer questions by who moved off the recommended option,
 * and that rows judged before the kinds were stored count as unknown.
 */
import { describe, expect, test } from 'bun:test';
import type { QuestionDeviation, ShadowRow } from '../services/supervision/shadow/shadow-types';
import { runDeviationReport } from './supervisor-shadow-deviation';
import { countDeviations } from './supervisor-shadow-deviation-scoring';

const dev = (kind: QuestionDeviation['kind'], i = 1): QuestionDeviation => ({
  questionId: `Q${i}`,
  rapi: 'A',
  actual: 'B',
  recommended: 'A',
  kind,
});
const row = (over: Partial<ShadowRow> & { withK?: QuestionDeviation[] } = {}): ShadowRow => {
  const { withK, ...rest } = over;
  return {
    version: 1,
    key: 'pause:1',
    taskId: 1,
    pauseTransitionId: 1,
    pausedAt: '2026-12-01T00:00:00.000Z',
    state: 'judged',
    questionSha256: 'x',
    questionIds: ['Q1'],
    category: 'design_choice',
    freeText: false,
    needsHuman: false,
    bodyTruncated: false,
    variants: null,
    verdicts: {
      withKnowledge: { verdict: 'mismatch', reason: null },
      withoutKnowledge: { verdict: 'mismatch', reason: null },
    },
    closedReason: null,
    answeredAt: null,
    judgedAt: null,
    ...(withK ? { deviations: { withKnowledge: withK, withoutKnowledge: [] } } : {}),
    ...rest,
  };
};

describe('countDeviations', () => {
  test('scoring: 種類別件数と unknown', () => {
    const r = countDeviations(
      [
        row({ withK: [dev('operator_deviated'), dev('match', 2)] }),
        row({ withK: [dev('rapi_deviated')] }),
        row({ withK: [dev('both_deviated')] }),
        row({ withK: [dev('no_recommendation')] }),
      ],
      'withKnowledge',
      0,
    );
    expect(r.questions).toEqual({
      match: 1,
      operator_deviated: 1,
      rapi_deviated: 1,
      both_deviated: 1,
      no_recommendation: 1,
      unknown: 0,
    });
    expect(r.mismatchedAnswers).toBe(4);
  });

  test('scoring: 種類の無い過去の行は unknown', () => {
    const rows = [row(), row({ withK: [dev('rapi_deviated')] }), row()];
    const r = countDeviations(rows, 'withKnowledge', 0);
    expect(r.questions.unknown).toBe(2);
    expect(r.questions.rapi_deviated).toBe(1);
    expect(r.mismatchedAnswers).toBe(3);
  });

  test('scoring: 判定できない行は数えない', () => {
    const indeterminate = row({
      verdicts: {
        withKnowledge: { verdict: 'indeterminate', reason: 'free_text' },
        withoutKnowledge: { verdict: 'indeterminate', reason: 'free_text' },
      },
    });
    const r = countDeviations(
      [indeterminate, row({ needsHuman: true }), row({ state: 'pending', verdicts: null })],
      'withKnowledge',
      0,
    );
    expect(r.questions.unknown).toBe(0);
    expect(r.mismatchedAnswers).toBe(0);
  });

  test('scoring: 空と読めない行', () => {
    const r = countDeviations([], 'withKnowledge', 3);
    expect(r.unreadable).toBe(3);
    expect(Object.values(r.questions).every((n) => n === 0)).toBe(true);
  });

  test('scoring: variant を切り替えられる', () => {
    const r = countDeviations(
      [row({ deviations: { withKnowledge: [], withoutKnowledge: [dev('both_deviated')] } })],
      'withoutKnowledge',
      0,
    );
    expect(r.questions.both_deviated).toBe(1);
  });
});

describe('supervisor-shadow-deviation の入口', () => {
  // 保存された resultJson を readShadowRows 経由で読ませる。
  const dbOf = (results: (string | null)[]) => ({
    assistantAction: {
      findMany: async () =>
        results.map((resultJson, i) => ({ id: i + 1, argumentsJson: null, resultJson })),
      updateMany: async () => ({ count: 0 }),
    },
  });

  test('種類別件数と unknown', async () => {
    const withKinds = row({ withK: [dev('rapi_deviated'), dev('match', 2)] });
    const legacy = row(); // 種類の無い過去の行
    const db = dbOf([JSON.stringify(withKinds), JSON.stringify(legacy), 'not json', null]);
    const out = JSON.parse(await runDeviationReport(db, ['--json']));
    expect(out.questions).toMatchObject({ rapi_deviated: 1, match: 1, unknown: 1 });
    expect(out.unreadable).toBe(2);
    const text = await runDeviationReport(db, []);
    expect(text).toContain('rapi_deviated: 1');
    expect(text).toContain('unknown: 1');
  });

  test('--variant withoutKnowledge は別の回答案を数える', async () => {
    const r = row({ deviations: { withKnowledge: [], withoutKnowledge: [dev('both_deviated')] } });
    const out = JSON.parse(
      await runDeviationReport(dbOf([JSON.stringify(r)]), [
        '--json',
        '--variant',
        'withoutKnowledge',
      ]),
    );
    expect(out.variant).toBe('withoutKnowledge');
    expect(out.questions.both_deviated).toBe(1);
  });
});
