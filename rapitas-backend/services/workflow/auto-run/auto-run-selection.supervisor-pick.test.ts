/**
 * auto-run-selection.supervisor-pick.test
 *
 * A task the supervisor labelled `supervisor-pick` is evaluated first, whatever its
 * priority, so the supervisor can run the improvement it judged most effective
 * (2026-12-08: 1781 blocked 1819 while it sat at medium behind high tasks). It still
 * passes the same filters: a refused pick does not stop the next candidate.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { setupParkedSelection as setup } from './parallel/__tests__/fake-park-db.test-support';
import { resetWaitAging } from './auto-run-wait-aging';
import type { ParallelFilter } from './parallel/parallel-types';
import { SUPERVISOR_PICK_LABEL, isSupervisorPick } from './supervisor-pick';

const PICK = JSON.stringify([SUPERVISOR_PICK_LABEL]);

beforeEach(() => resetWaitAging(() => 1_000_000));
afterEach(() => resetWaitAging());

describe('selectNextTask — supervisor picks go first', () => {
  const cases: Array<{
    name: string;
    candidates: Array<{ id: number; priority: string; labels?: string }>;
    expected: number;
  }> = [
    {
      name: 'a medium pick runs before an older urgent task',
      candidates: [
        { id: 30, priority: 'urgent' },
        { id: 31, priority: 'medium', labels: PICK },
      ],
      expected: 31,
    },
    {
      name: 'a low pick runs before high tasks',
      candidates: [
        { id: 30, priority: 'high' },
        { id: 31, priority: 'high' },
        { id: 32, priority: 'low', labels: PICK },
      ],
      expected: 32,
    },
    {
      name: 'two picks keep priority order between them',
      candidates: [
        { id: 30, priority: 'high' },
        { id: 31, priority: 'low', labels: PICK },
        { id: 32, priority: 'medium', labels: PICK },
      ],
      expected: 32,
    },
    {
      name: 'no pick → priority order as before',
      candidates: [
        { id: 30, priority: 'medium' },
        { id: 31, priority: 'high', labels: '["other"]' },
      ],
      expected: 31,
    },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const s = setup({ candidates: c.candidates, items: [] });
      const result = await s.select();
      expect(result.found && result.taskId).toBe(c.expected);
    });
  }

  // 2026-12-08 04:53: aged 1654 was judged before the pick 1781 — the pick stage moved aged
  // candidates back to the front after the supervisor's order had been applied.
  test('a pick runs before a high task that has waited past the aging threshold', async () => {
    let now = 1_000_000;
    resetWaitAging(() => now);
    const s = setup({
      candidates: [
        { id: 30, priority: 'high' },
        { id: 31, priority: 'medium', labels: PICK },
      ],
      items: [],
    });
    const refuseAll: ParallelFilter = async () => ({
      ok: false,
      reason: 'file_overlap',
      detail: 't',
    });
    await s.select(refuseAll); // starts the wait clock of both
    now += 3 * 60 * 60_000;
    const judged: number[] = [];
    const record: ParallelFilter = async ({ id }) => {
      judged.push(id);
      return { ok: true };
    };
    const result = await s.select(record);
    expect(result.found && result.taskId).toBe(31);
    expect(judged[0]).toBe(31);
  });

  test('a pick the parallel filter refuses gives way to the next candidate', async () => {
    const s = setup({
      candidates: [
        { id: 30, priority: 'high' },
        { id: 31, priority: 'medium', labels: PICK },
      ],
      items: [],
    });
    const refusePick: ParallelFilter = async ({ id }) =>
      id === 31 ? { ok: false, reason: 'file_overlap', detail: 'test' } : { ok: true };
    const result = await s.select(refusePick);
    expect(result.found && result.taskId).toBe(30);
  });
});

describe('isSupervisorPick', () => {
  test.each([
    [PICK, true],
    ['["a","supervisor-pick"]', true],
    ['[]', false],
    [null, false],
    ['not json', false],
    ['["supervisor-pick-old"]', false],
  ] as const)('%p → %p', (labels, expected) => {
    expect(isSupervisorPick(labels)).toBe(expected);
  });
});
