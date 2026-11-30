/**
 * bounce-rate tests
 *
 * Bounces per completed phase, today (JST) against the seven days before.
 * Fixed transition rows stand in for the database.
 */
import { describe, expect, test } from 'bun:test';
import { BOUNCE_NUMERATOR_CAUSES, computeBounceRate, jstDayStart } from './bounce-rate';
import type { StatusTransition } from './status-source';

// 2026-11-29 12:00 JST.
const NOW = new Date('2026-11-29T03:00:00Z');
const TODAY = jstDayStart(NOW);
const DAY = 86_400_000;

function row(cause: string, at: Date, metadata: string | null = null): StatusTransition {
  return { taskId: 1, cause, fromStatus: 'a', toStatus: 'b', metadata, createdAt: at };
}

/** `n` rows of one cause at the given instant. */
function many(n: number, cause: string, at: Date): StatusTransition[] {
  return Array.from({ length: n }, () => row(cause, at));
}

const inToday = new Date(TODAY.getTime() + 60_000);
const inBaseline = new Date(TODAY.getTime() - 3 * DAY);

describe('jstDayStart', () => {
  test('is midnight JST, i.e. 15:00 UTC the day before', () => {
    expect(TODAY.toISOString()).toBe('2026-11-28T15:00:00.000Z');
  });
});

describe('computeBounceRate', () => {
  test('the numerator includes the causes the operator named', () => {
    for (const c of [
      'verify_repair',
      'requirement_evidence_replan',
      'adversarial_review_failed',
      'plan_critic_failed',
      'ci_repair',
    ]) {
      expect(BOUNCE_NUMERATOR_CAUSES).toContain(c);
    }
  });

  test('decreasing: today is lower than the baseline', () => {
    const rows = [
      ...many(10, 'phase_completed:implementer', inToday),
      ...many(1, 'verify_repair', inToday),
      ...many(20, 'phase_completed:planner', inBaseline),
      ...many(10, 'adversarial_review_failed', inBaseline),
    ];
    const r = computeBounceRate(rows, NOW);
    expect(r.today).toMatchObject({ bounces: 1, phases: 10 });
    expect(r.baseline).toMatchObject({ bounces: 10, phases: 20 });
    expect(r.direction).toBe('down');
  });

  test('increasing', () => {
    const rows = [
      ...many(5, 'phase_completed:implementer', inToday),
      ...many(4, 'requirement_evidence_replan', inToday),
      ...many(10, 'phase_completed:planner', inBaseline),
      ...many(1, 'plan_critic_failed', inBaseline),
    ];
    expect(computeBounceRate(rows, NOW).direction).toBe('up');
  });

  test('flat when the rates are equal', () => {
    const rows = [
      ...many(5, 'phase_completed:implementer', inToday),
      ...many(1, 'verify_repair', inToday),
      ...many(10, 'phase_completed:planner', inBaseline),
      ...many(2, 'verify_repair', inBaseline),
    ];
    expect(computeBounceRate(rows, NOW).direction).toBe('flat');
  });

  test('insufficient when either denominator is under five', () => {
    const rows = [
      ...many(4, 'phase_completed:implementer', inToday),
      ...many(3, 'verify_repair', inToday),
      ...many(10, 'phase_completed:planner', inBaseline),
    ];
    const r = computeBounceRate(rows, NOW);
    expect(r.direction).toBe('insufficient');
    expect(r.today.rate).toBeNull();
  });

  test('empty input is insufficient, not zero', () => {
    const r = computeBounceRate([], NOW);
    expect(r.direction).toBe('insufficient');
    expect(r.today).toMatchObject({ bounces: 0, phases: 0, rate: null });
  });

  test('rows older than the baseline and unrelated causes are ignored', () => {
    const rows = [
      ...many(9, 'verify_repair', new Date(TODAY.getTime() - 9 * DAY)),
      row('question_resolved', inToday),
      ...many(5, 'phase_completed:implementer', inToday),
    ];
    const r = computeBounceRate(rows, NOW);
    expect(r.today.bounces).toBe(0);
    expect(r.baseline.bounces).toBe(0);
  });

  test('the definition sentence travels with the result', () => {
    const r = computeBounceRate([], NOW);
    expect(r.definition).toContain('phase_completed:');
    expect(r.definition).toContain('verify_repair');
    expect(r.definition).toContain('JST');
  });

  test('lists the top bounce kinds of today', () => {
    const rows = [
      ...many(5, 'phase_completed:implementer', inToday),
      row('verify_repair', inToday, JSON.stringify({ reason: '差分レビュー不合格: plan gap' })),
    ];
    const r = computeBounceRate(rows, NOW);
    expect(r.topKinds.length).toBe(1);
    expect(r.topKinds[0].count).toBe(1);
  });
});

// Verify R7 (task 1604): the numerator is exactly the operator's answer 7 —
// verify_repair, ci_repair (the adopted criterion) and the three it added —
// so the weekly set's research_critic_* and plan_critic_exhausted are not
// counted.
describe('the numerator is the confirmed definition', () => {
  test('is exactly the five confirmed causes', () => {
    expect([...BOUNCE_NUMERATOR_CAUSES].sort()).toEqual(
      [
        'adversarial_review_failed',
        'ci_repair',
        'plan_critic_failed',
        'requirement_evidence_replan',
        'verify_repair',
      ].sort(),
    );
  });

  test('weekly-only causes are left out of the count and named in the definition', () => {
    const rows = [
      ...many(5, 'phase_completed:implementer', inToday),
      row('research_critic_failed', inToday),
      row('research_critic_exhausted', inToday),
      row('plan_critic_exhausted', inToday),
    ];
    const r = computeBounceRate(rows, NOW);
    expect(r.today.bounces).toBe(0);
    expect(r.definition).toContain('research_critic_failed');
    expect(r.definition).toContain('数えない');
  });
});
