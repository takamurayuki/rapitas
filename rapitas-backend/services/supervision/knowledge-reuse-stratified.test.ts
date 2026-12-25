/**
 * knowledge-reuse-stratified tests
 *
 * Pins the Mantel-Haenszel weighted difference over workflow-mode strata.
 * The DB read is covered through GET in the routes test.
 */
import { describe, expect, mock, test } from 'bun:test';
import type { TaskOutcome } from './knowledge-reuse-evaluator';

mock.module('../../config/database', () => ({ prisma: {} }));

const { computeStratifiedKnowledgeEffect } = await import('./knowledge-reuse-stratified');

/** [workflowMode, hadCase, successes, total] */
type Cell = [mode: string | null, hadCase: boolean, successes: number, total: number];

function build(cells: Cell[]) {
  const outcomes: TaskOutcome[] = [];
  const treatments = new Map<number, boolean>();
  const modes = new Map<number, string | null>();
  for (const [mode, hadCase, successes, total] of cells) {
    for (let i = 0; i < total; i += 1) {
      const taskId = outcomes.length + 1;
      outcomes.push({ taskId, success: i < successes, uncertain: false });
      treatments.set(taskId, hadCase);
      modes.set(taskId, mode);
    }
  }
  return { outcomes, treatments, modes };
}

function compute(cells: Cell[]) {
  const { outcomes, treatments, modes } = build(cells);
  return computeStratifiedKnowledgeEffect(outcomes, treatments, modes);
}

const SCENARIO_1: Cell[] = [
  ['lightweight', true, 6, 10],
  ['lightweight', false, 3, 10],
  ['standard', true, 5, 10],
  ['standard', false, 5, 10],
];

describe('computeStratifiedKnowledgeEffect', () => {
  test('scenario 1: weights the per-mode differences', () => {
    expect(compute(SCENARIO_1)).toEqual({ stratifiedEffectSize: 0.15, strataUsed: 2 });
  });

  test('scenario 2: skips a stratum with no treated task', () => {
    expect(compute([...SCENARIO_1, ['comprehensive', false, 2, 5]])).toEqual({
      stratifiedEffectSize: 0.15,
      strataUsed: 2,
    });
  });

  test('scenario 3: puts a null workflowMode into the unknown stratum', () => {
    expect(
      compute([
        [null, true, 4, 5],
        [null, false, 1, 5],
      ]),
    ).toEqual({ stratifiedEffectSize: 0.6, strataUsed: 1 });
  });

  test('scenario 4: returns null when no stratum has both groups', () => {
    expect(
      compute([
        ['lightweight', true, 3, 3],
        ['standard', false, 1, 4],
      ]),
    ).toEqual({ stratifiedEffectSize: null, strataUsed: 0 });
  });

  test('scenario 5: counts an uncertain task as a failure', () => {
    const { outcomes, treatments, modes } = build(SCENARIO_1);
    outcomes.push({ taskId: 999, success: false, uncertain: true });
    treatments.set(999, true);
    modes.set(999, 'lightweight');

    expect(computeStratifiedKnowledgeEffect(outcomes, treatments, modes)).toEqual({
      stratifiedEffectSize: 0.126,
      strataUsed: 2,
    });
  });

  test('returns null and 0 for empty input', () => {
    expect(compute([])).toEqual({ stratifiedEffectSize: null, strataUsed: 0 });
  });

  test('excludes a task whose treatment is unknown', () => {
    const { outcomes, treatments, modes } = build(SCENARIO_1);
    outcomes.push({ taskId: 999, success: true, uncertain: false });
    modes.set(999, 'lightweight');

    expect(computeStratifiedKnowledgeEffect(outcomes, treatments, modes)).toEqual({
      stratifiedEffectSize: 0.15,
      strataUsed: 2,
    });
  });

  test('removes a difference that comes only from the mode mix', () => {
    expect(
      compute([
        ['lightweight', true, 18, 20],
        ['lightweight', false, 9, 10],
        ['standard', true, 2, 10],
        ['standard', false, 4, 20],
      ]),
    ).toEqual({ stratifiedEffectSize: 0, strataUsed: 2 });
  });

  test('uses a stratum with one task in each group', () => {
    expect(
      compute([
        ['standard', true, 1, 1],
        ['standard', false, 0, 1],
      ]),
    ).toEqual({ stratifiedEffectSize: 1, strataUsed: 1 });
  });
});
