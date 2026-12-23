/**
 * goal-reschedule-plan.test
 *
 * Date calculation of the reschedule draft and the weekly review window.
 */
import { describe, expect, test } from 'bun:test';
import { isReviewWindow, planReschedule, weekStartInstant } from './goal-reschedule-plan';

const day = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min);
const task = (id: number, dueDate: Date) => ({ id, title: `t${id}`, dueDate });
const NOW = day(2026, 12, 18, 10);
const to = (plan: ReturnType<typeof planReschedule>) =>
  Object.fromEntries((plan?.changes ?? []).map((c) => [c.taskId, c.to]));
const iso = (d: Date) => d.toISOString();

describe('planReschedule', () => {
  test('returns no draft when nothing is overdue', () => {
    expect(planReschedule(NOW, [task(1, day(2026, 12, 25))], [])).toBeNull();
    expect(planReschedule(NOW, [], [])).toBeNull();
  });

  test('今日0時の期限は超過でない', () => {
    expect(planReschedule(NOW, [task(1, day(2026, 12, 18))], [])).toBeNull();
  });

  test('終点が無ければ1日1件', () => {
    const plan = planReschedule(NOW, [task(2, day(2026, 12, 11)), task(1, day(2026, 12, 10))], []);
    expect(to(plan)).toEqual({ 1: iso(day(2026, 12, 18)), 2: iso(day(2026, 12, 19)) });
    expect(plan?.endIsNew).toBe(true);
    expect(plan?.endDate).toBe(iso(day(2026, 12, 19)));
  });

  test('終点が今日なら今日に置く', () => {
    const plan = planReschedule(NOW, [task(1, day(2026, 12, 10)), task(2, day(2026, 12, 18))], []);
    expect(to(plan)).toEqual({ 1: iso(day(2026, 12, 18)) });
    expect(plan?.endIsNew).toBe(false);
  });

  test('spreads evenly up to the latest future due date, including milestones', () => {
    const plan = planReschedule(
      NOW,
      [task(1, day(2026, 12, 10)), task(2, day(2026, 12, 11))],
      [day(2026, 12, 28)],
    );
    expect(to(plan)).toEqual({ 1: iso(day(2026, 12, 23)), 2: iso(day(2026, 12, 28)) });
    expect(plan?.endDate).toBe(iso(day(2026, 12, 28)));
  });

  test('超過でないタスクは後ろへ動かない', () => {
    const plan = planReschedule(
      NOW,
      [task(1, day(2026, 12, 10)), task(2, day(2026, 12, 19)), task(3, day(2026, 12, 30))],
      [],
    );
    // 12 days to the end: candidates +4, +8, +12. Task 2 keeps its earlier day.
    expect(to(plan)).toEqual({ 1: iso(day(2026, 12, 22)) });
  });

  test('同じ期限はID順', () => {
    const plan = planReschedule(NOW, [task(9, day(2026, 12, 10)), task(3, day(2026, 12, 10))], []);
    expect(plan?.changes.map((c) => c.taskId)).toEqual([3, 9]);
    expect(to(plan)).toEqual({ 3: iso(day(2026, 12, 18)), 9: iso(day(2026, 12, 19)) });
  });

  test('年をまたぐ配置', () => {
    const plan = planReschedule(
      day(2026, 12, 30, 10),
      [task(1, day(2026, 12, 1)), task(2, day(2026, 12, 2)), task(3, day(2026, 12, 3))],
      [],
    );
    expect(to(plan)).toEqual({
      1: iso(day(2026, 12, 30)),
      2: iso(day(2026, 12, 31)),
      3: iso(day(2027, 1, 1)),
    });
  });

  test('keeps the local time of the original due date and records the old value', () => {
    const plan = planReschedule(NOW, [task(1, day(2026, 12, 10, 9, 30))], []);
    expect(plan?.changes).toEqual([
      {
        taskId: 1,
        title: 't1',
        from: iso(day(2026, 12, 10, 9, 30)),
        to: iso(day(2026, 12, 18, 9, 30)),
      },
    ]);
  });
});

describe('review window', () => {
  test.each([
    ['2026-12-18T08:59:59+09:00', false],
    ['2026-12-18T09:00:00+09:00', true],
    ['2026-12-19T00:00:00+09:00', true],
    ['2026-12-20T23:59:00+09:00', true],
    ['2026-12-21T00:00:00+09:00', false],
    ['2026-12-17T12:00:00+09:00', false],
  ])('点検の時間帯の端 %s', (at, inside) => {
    expect(isReviewWindow(new Date(at))).toBe(inside);
  });

  test('the week starts Monday 00:00 JST', () => {
    expect(weekStartInstant(new Date('2026-12-20T23:59:00+09:00'))).toEqual(
      new Date('2026-12-14T00:00:00+09:00'),
    );
  });
});
