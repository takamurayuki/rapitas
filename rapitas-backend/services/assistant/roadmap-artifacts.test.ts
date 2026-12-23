/**
 * roadmap-artifacts.test
 *
 * A step that uses something comes after the step that makes it: the three
 * scenes of task 2249.
 */
import { describe, expect, test } from 'bun:test';
import { orderByArtifacts } from './roadmap-artifacts';
import type { DraftStep } from './roadmap-types';

const step = (title: string, extra: Partial<DraftStep> = {}): DraftStep => ({
  title,
  description: title,
  acceptanceCriteria: ['x'],
  ...extra,
});
const titles = (steps: DraftStep[]) => steps.map((s) => s.title);
const order = (steps: DraftStep[]) => orderByArtifacts(steps, { today: new Date('2026-12-23') });

describe('orderByArtifacts', () => {
  test('作る手順が無い: 使う手順の前に追加する', () => {
    const result = order([
      step('演習する'),
      step('見直す', { uses: ['間違いノート'], dueDate: '2027-01-10', milestoneIndex: 1 }),
    ]);

    expect(titles(result)).toEqual(['演習する', '間違いノートを作る', '見直す']);
    expect(result[1]).toMatchObject({ dueDate: '2027-01-10', milestoneIndex: 1 });
  });

  test('後にある: 作る手順を前へ移す', () => {
    // NOTE: Full-width and upper-case spellings must name the same thing.
    const result = order([
      step('見直す', { uses: ['ａｎｋｉデッキ'], dueDate: '2027-01-10', milestoneIndex: 0 }),
      step('演習する'),
      step('デッキを作る', {
        produces: ['Ankiデッキ '],
        dueDate: '2027-02-01',
        milestoneIndex: 1,
      }),
    ]);

    expect(titles(result)).toEqual(['デッキを作る', '見直す', '演習する']);
    expect(result[0]).toMatchObject({ dueDate: '2027-01-10', milestoneIndex: 0 });
  });

  test('前にある: 順序を変えない', () => {
    const steps = [
      step('ノートを作る', { produces: ['ノート'] }),
      step('演習する'),
      step('見直す', { uses: ['ノート'] }),
    ];

    expect(order(steps)).toEqual(steps);
  });
});
