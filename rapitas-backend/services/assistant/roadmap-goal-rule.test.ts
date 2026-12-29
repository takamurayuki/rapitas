/**
 * roadmap-goal-rule.test
 *
 * The none→new rule reads only the placement kind and the step count.
 */
import { describe, expect, test } from 'bun:test';
import { GOAL_MIN_STEPS, promoteNoneToGoal } from './roadmap-goal-rule';

describe('promoteNoneToGoal', () => {
  test('promotes none to new at exactly the threshold', () => {
    expect(GOAL_MIN_STEPS).toBe(3);
    expect(promoteNoneToGoal({ kind: 'none', reason: 'r' }, '転職する', 3)).toEqual({
      kind: 'new',
      name: '転職する',
      reason: 'r',
    });
  });

  test('keeps none below the threshold', () => {
    const none = { kind: 'none' as const, reason: 'r' };
    expect(promoteNoneToGoal(none, '転職する', 2)).toBe(none);
  });

  test('keeps none with no steps', () => {
    const none = { kind: 'none' as const };
    expect(promoteNoneToGoal(none, '転職する', 0)).toBe(none);
  });

  test('leaves existing untouched', () => {
    const existing = { kind: 'existing' as const, id: 1 };
    expect(promoteNoneToGoal(existing, 'g', 5)).toBe(existing);
  });

  test('leaves new untouched', () => {
    const made = { kind: 'new' as const, name: 'x' };
    expect(promoteNoneToGoal(made, 'g', 5)).toBe(made);
  });

  test('cuts the goal name at MAX_TITLE', () => {
    const out = promoteNoneToGoal({ kind: 'none' }, 'あ'.repeat(130), 3);
    expect(out.kind === 'new' && out.name.length).toBe(120);
  });
});
