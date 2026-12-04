/**
 * delegation-demotion.test
 *
 * Task 1746, acceptance criterion 2: a delegated kind goes back to shadow
 * answers when, among its newest 20 settled delegated answers, more were
 * followed by a bounce or a new question than in the 20 shadow answers it was
 * enabled on, or when an outcome cannot be read. Pure rules; one case per row.
 */
import { describe, expect, test } from 'bun:test';
import type { TransitionRow } from '../answer-records/answer-record-collect';
import type { ShadowRow } from '../shadow/shadow-types';
import {
  assessDelegatedAnswers,
  classifyOutcome,
  computeBaseline,
  evaluateDemotion,
  type DelegatedAnswerResult,
  type TaskOutcomeSource,
} from './delegation-demotion';
import type { DelegationState } from './delegation-policy';

const NOW = new Date('2026-12-04T12:00:00Z');
const OLD = new Date('2026-12-04T00:00:00Z');

let nextId = 1;
const tr = (
  taskId: number,
  cause: string,
  toStatus: string,
  metadata: unknown = {},
): TransitionRow => ({
  id: nextId++,
  taskId,
  cause,
  actor: 'system',
  fromStatus: null,
  toStatus,
  createdAt: OLD,
  metadata: typeof metadata === 'string' ? metadata : JSON.stringify(metadata),
});

const pauseOf = (taskId: number) => tr(taskId, 'file_saved:question', 'awaiting_question');
const answerOf = (taskId: number, metadata: unknown = { actor: 'user' }) =>
  tr(taskId, 'question_resolved', 'in_progress', metadata);
const AFTER: Record<string, (taskId: number) => TransitionRow[]> = {
  good: (t) => [tr(t, 'file_saved:verify', 'completed')],
  bounce: (t) => [tr(t, 'verify_repair', 'in_progress')],
  requestion: (t) => [pauseOf(t)],
  none: () => [],
};

describe('classifyOutcome', () => {
  test.each([
    ['completed after the answer', 'good', 'completed', 'good'],
    ['bounced before completing', 'bounce', 'in_progress', 'bad'],
    ['asked again', 'requestion', 'awaiting_question', 'bad'],
    ['nothing yet', 'none', 'in_progress', 'unsettled'],
    ['task row missing', 'good', undefined, 'unreadable'],
  ] as const)('%s → %s', (_name, after, status, expected) => {
    const rows = [pauseOf(1), answerOf(1), ...AFTER[after](1)];
    const answerId = rows[1].id;
    expect(classifyOutcome(rows, answerId, Number.MAX_SAFE_INTEGER, status, NOW)).toBe(expected);
  });

  test('the window ends at the next answer', () => {
    const rows = [pauseOf(1), answerOf(1), pauseOf(1), answerOf(1), ...AFTER.bounce(1)];
    expect(classifyOutcome(rows, rows[1].id, rows[3].id, 'in_progress', NOW)).toBe('bad');
    // A bounce after the window end is the next answer's, not this one's.
    const later = [
      pauseOf(1),
      answerOf(1),
      tr(1, 'x', 'completed'),
      answerOf(1),
      ...AFTER.bounce(1),
    ];
    expect(classifyOutcome(later, later[1].id, later[3].id, 'in_progress', NOW)).toBe('good');
  });
});

/** One judged shadow row on its own task with `after` following the operator's answer. */
function judged(taskId: number, after: keyof typeof AFTER, category = 'design_choice') {
  const pause = pauseOf(taskId);
  const rows = [pause, answerOf(taskId), ...AFTER[after](taskId)];
  const row = {
    key: `pause:${pause.id}`,
    taskId,
    pauseTransitionId: pause.id,
    state: 'judged',
    category,
    needsHuman: false,
    answeredAt: new Date(OLD.getTime() + taskId * 1000).toISOString(),
    verdicts: {
      withKnowledge: { verdict: 'match', reason: null },
      withoutKnowledge: { verdict: 'match', reason: null },
    },
  } as unknown as ShadowRow;
  return { row, rows };
}

function shadowSet(spec: (keyof typeof AFTER)[], category = 'design_choice') {
  const made = spec.map((after, i) => judged(1000 + i, after, category));
  const tasks = new Map<number, TaskOutcomeSource>(
    made.map((m) => [m.row.taskId, { transitions: m.rows, status: 'in_progress' }]),
  );
  return { rows: made.map((m) => m.row), tasks };
}
const times = <T>(n: number, v: T) => Array.from({ length: n }, () => v);

describe('computeBaseline', () => {
  test.each([
    ['20 settled, 3 bad', [...times(3, 'bounce'), ...times(17, 'good')], { bad: 3, total: 20 }],
    ['19 settled is too few', times(19, 'good'), null],
    ['unsettled rows are skipped', [...times(5, 'none'), ...times(19, 'good')], null],
    [
      'only the newest 20 settled count',
      [...times(4, 'bounce'), ...times(20, 'good')],
      { bad: 0, total: 20 },
    ],
  ] as const)('%s', (_name, spec, expected) => {
    const { rows, tasks } = shadowSet([...spec]);
    const baseline = computeBaseline('design_choice', rows, tasks);
    expect(baseline === null ? null : { bad: baseline.bad, total: baseline.total }).toEqual(
      expected,
    );
  });

  test('another kind is not counted', () => {
    const { rows, tasks } = shadowSet(times(20, 'good'), 'criteria_adoption');
    expect(computeBaseline('design_choice', rows, tasks)).toBeNull();
  });
});

const state = (baselineBad: number | null): DelegationState => ({
  version: 1,
  category: 'design_choice',
  state: 'active',
  activationId: 'act-2',
  activationTransitionId: 500,
  baseline: baselineBad === null ? null : { bad: baselineBad, total: 20, keys: [] },
  reason: null,
  at: OLD.toISOString(),
});
const results = (
  spec: Record<DelegatedAnswerResult['outcome'], number>,
  order: DelegatedAnswerResult['outcome'][] = ['unsettled', 'bad', 'good', 'unreadable'],
) => order.flatMap((o) => times(spec[o] ?? 0, { key: 'k', outcome: o }));

describe('evaluateDemotion (acceptance criterion 2)', () => {
  test.each([
    [
      'equal to the baseline stays',
      2,
      results({ bad: 2, good: 18, unsettled: 0, unreadable: 0 }),
      false,
      null,
    ],
    [
      'one more than the baseline demotes',
      2,
      results({ bad: 3, good: 17, unsettled: 0, unreadable: 0 }),
      true,
      'worse',
    ],
    [
      'fewer than 20 answers already over the baseline',
      2,
      results({ bad: 3, good: 1, unsettled: 0, unreadable: 0 }),
      true,
      'worse',
    ],
    [
      'fewer than 20 answers within the baseline',
      2,
      results({ bad: 2, good: 1, unsettled: 0, unreadable: 0 }),
      false,
      null,
    ],
    [
      'unsettled answers do not push out older bad ones',
      0,
      results({ bad: 1, good: 0, unsettled: 25, unreadable: 0 }),
      true,
      'worse',
    ],
    [
      'only the newest 20 settled count',
      0,
      [...times(20, { key: 'n', outcome: 'good' as const }), { key: 'o', outcome: 'bad' as const }],
      false,
      null,
    ],
    [
      'a bad outcome counts before completion',
      0,
      results({ bad: 1, good: 0, unsettled: 0, unreadable: 0 }),
      true,
      'worse',
    ],
    [
      'an unreadable outcome demotes',
      5,
      results({ bad: 0, good: 3, unsettled: 0, unreadable: 1 }),
      true,
      'unreadable',
    ],
    ['no answers yet stays', 0, [], false, null],
    ['an active state without a baseline demotes', null, [], true, 'unreadable'],
  ] as const)('%s', (_name, baselineBad, list, demote, reason) => {
    const verdict = evaluateDemotion(state(baselineBad), [...list]);
    expect(verdict.demote).toBe(demote);
    if (verdict.demote) expect(verdict.reason).toBe(reason);
  });
});

const mark = (activationId: string, pauseTransitionId: number, category = 'design_choice') => ({
  rapiDelegation: { v: 1, category, activationId, pauseTransitionId, shadowActionId: 1 },
});
const audit = (pauseTransitionId: number, activationId = 'act-2', appliedAt = OLD) => ({
  id: pauseTransitionId,
  resultJson: JSON.stringify({
    category: 'design_choice',
    activationId,
    pauseTransitionId,
    taskId: 9,
    appliedAt: appliedAt.toISOString(),
  }),
  createdAt: appliedAt,
});

describe('assessDelegatedAnswers', () => {
  function delegated(
    taskId: number,
    after: keyof typeof AFTER,
    activationId = 'act-2',
    id?: number,
  ) {
    const pause = pauseOf(taskId);
    const answer = answerOf(taskId, mark(activationId, pause.id));
    if (id !== undefined) answer.id = id;
    // Rows after the answer keep ids above it, as they would in the DB.
    const later = AFTER[after](taskId).map((t, i) => ({ ...t, id: answer.id + i + 1 }));
    return { answer, rows: [pause, answer, ...later] };
  }
  const run = (
    items: ReturnType<typeof delegated>[],
    extra: Partial<Parameters<typeof assessDelegatedAnswers>[0]> = {},
  ) =>
    assessDelegatedAnswers({
      category: 'design_choice',
      state: state(0),
      marked: items.map((i) => i.answer),
      audits: [],
      tasks: new Map(
        items.map((i) => [i.answer.taskId, { transitions: i.rows, status: 'in_progress' }]),
      ),
      now: NOW,
      ...extra,
    }).map((r) => r.outcome);

  test.each([
    [
      'a bounced delegated answer is bad',
      () => run([delegated(1, 'bounce', 'act-2', 600)]),
      ['bad'],
    ],
    ['a completed one is good', () => run([delegated(1, 'good', 'act-2', 600)]), ['good']],
    ['a previous activation is not counted', () => run([delegated(1, 'bounce', 'act-1', 600)]), []],
    [
      'a row older than the activation is not counted',
      () => run([delegated(1, 'bounce', 'act-2', 400)]),
      [],
    ],
    [
      'another kind is not counted',
      () => {
        const d = delegated(1, 'bounce', 'act-2', 600);
        d.answer.metadata = JSON.stringify(mark('act-2', 1, 'criteria_adoption'));
        return run([d]);
      },
      [],
    ],
    [
      'a missing task is unreadable',
      () => {
        const d = delegated(1, 'good', 'act-2', 600);
        return run([d], { tasks: new Map([[1, { transitions: d.rows, status: undefined }]]) });
      },
      ['unreadable'],
    ],
    [
      'an unparseable mark after the activation is unreadable',
      () => {
        const d = delegated(1, 'good', 'act-2', 600);
        d.answer.metadata = '{"rapiDelegation": broken';
        return run([d]);
      },
      ['unreadable'],
    ],
    [
      'an unparseable mark before the activation is not counted',
      () => {
        const d = delegated(1, 'good', 'act-2', 400);
        d.answer.metadata = '{"rapiDelegation": broken';
        return run([d]);
      },
      [],
    ],
    [
      'an audit record without its marked answer is unreadable',
      () => run([], { audits: [audit(77)] }),
      ['unreadable'],
    ],
    ['a just-applied audit record waits', () => run([], { audits: [audit(77, 'act-2', NOW)] }), []],
    [
      'an audit record of a previous activation is not counted',
      () => run([], { audits: [audit(77, 'act-1')] }),
      [],
    ],
  ] as const)('%s', (_name, act, expected) => {
    expect(act()).toEqual([...expected]);
  });
});
