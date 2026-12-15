/**
 * auto-run-selection.aging.test
 *
 * Task 1820: an urgent/high candidate that waited past the threshold is evaluated before a task
 * returning from a park, on the head path and on the companion path (both call selectNextTask);
 * below the threshold the order of task 1600 is unchanged; the evaluation is recorded.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { selectNextTask } from './auto-run-selection';
import { buildParkResult, type ParkMark } from './parallel/parked-mark';
import {
  setupParkedSelection as setup,
  type FakeQueueItem,
} from './parallel/__tests__/fake-park-db.test-support';
import type { ParallelFilter } from './parallel/parallel-types';
import {
  agingThresholdMs,
  listWaiting,
  noteCandidatesSeen,
  recordAgedOutcome,
  recordHeadSkipped,
  resetWaitAging,
  setAgingEmit,
} from './auto-run-wait-aging';

let now = 0;
let events: Array<Record<string, unknown>> = [];
const THRESHOLD = 2_700_000;

beforeEach(() => {
  now = 1_000_000;
  events = [];
  resetWaitAging(() => now);
  setAgingEmit((f) => events.push(f));
  delete process.env.AUTO_RUN_PRIORITY_AGING_MS;
});
afterEach(() => {
  delete process.env.AUTO_RUN_PRIORITY_AGING_MS;
  resetWaitAging();
  setAgingEmit();
});

// A park whose opponent already left: the task is released and selectable.
const releasedPark = (taskId: number): FakeQueueItem => ({
  id: taskId * 10,
  taskId,
  themeId: 1,
  status: 'queued',
  result: buildParkResult({
    kind: 'recheck',
    peerTaskIds: [],
    peerPrNumbers: [],
    files: ['rapitas-backend/a.ts'],
    since: new Date(0).toISOString(),
    until: null,
    reason: 'released',
  } satisfies ParkMark),
});

// Candidate 20 is older (createdAt follows list order), so without aging it is chosen first.
const twoHigh = (second = 'high') => [
  { id: 20, priority: 'high' },
  { id: 21, priority: second },
];

/** First evaluation starts the clock; the second one runs `waitedMs` later. */
async function selectAfter(waitedMs: number, s: ReturnType<typeof setup>, filter?: ParallelFilter) {
  await s.select(filter);
  now += waitedMs;
  return s.select(filter);
}

describe('selectNextTask — aged urgent/high candidates go first', () => {
  const cases: Array<{ name: string; waited: number; second: string; expected: number }> = [
    {
      name: 'high past the threshold → ahead of the released park',
      waited: THRESHOLD,
      second: 'high',
      expected: 21,
    },
    {
      name: 'high just below the threshold → the park still goes first (1600)',
      waited: THRESHOLD - 1,
      second: 'high',
      expected: 20,
    },
    {
      name: 'medium past the threshold is not promoted',
      waited: THRESHOLD * 2,
      second: 'medium',
      expected: 20,
    },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const s = setup({ candidates: twoHigh(c.second), items: [releasedPark(20)] });
      // The park at 20 is released and chosen first in the first pass too; keep the clock for 21 only.
      const r = await selectAfter(c.waited, s);
      expect(r).toMatchObject({ found: true, taskId: c.expected });
    });
  }

  test('companion path (head 7 running, skipped) gives the same answer', async () => {
    const s = setup({ candidates: twoHigh(), items: [releasedPark(20)], head: 7 });
    await selectNextTask(s.prisma as unknown as PrismaClient, 1, 'priority', [7], 0);
    now += THRESHOLD;
    const r = await selectNextTask(s.prisma as unknown as PrismaClient, 1, 'priority', [7], 0);
    expect(r).toMatchObject({ found: true, taskId: 21 });
  });

  test('an aged task refused by file_overlap lets the next task use the slot, and is recorded', async () => {
    const s = setup({ candidates: twoHigh(), items: [] });
    const filter: ParallelFilter = async ({ id }) =>
      id === 21 ? { ok: false, reason: 'file_overlap', detail: 'ci-gate-tests.txt' } : { ok: true };
    const r = await selectAfter(THRESHOLD, s, filter);
    expect(r).toMatchObject({ found: true, taskId: 20 });
    expect(events).toContainEqual(
      expect.objectContaining({
        cause: 'aged_not_started',
        task: 21,
        reason: 'file_overlap',
        chosen: 20,
      }),
    );
  });

  test('once the overlap is gone the aged task starts before the released park', async () => {
    const items = [releasedPark(20)];
    const s = setup({ candidates: twoHigh(), items });
    let blocked = true;
    const filter: ParallelFilter = async ({ id }) =>
      id === 21 && blocked ? { ok: false, reason: 'file_overlap', detail: 'x' } : { ok: true };
    await s.select(filter);
    now += THRESHOLD;
    // Overlap still holds: the park of 20 takes the slot and its mark is claimed.
    expect(await s.select(filter)).toMatchObject({ found: true, taskId: 20 });
    // The opponent leaves: 20 returns from a park again and the overlap is gone, same session.
    items[0] = releasedPark(20);
    blocked = false;
    expect(await s.select(filter)).toMatchObject({ found: true, taskId: 21 });
  });

  test('a still-waiting park of an aged task stays passed over', async () => {
    const held: FakeQueueItem = {
      ...releasedPark(21),
      result: buildParkResult({
        kind: 'recheck',
        peerTaskIds: [7],
        peerPrNumbers: [],
        files: ['a.ts'],
        since: new Date(now - 60_000).toISOString(),
        until: null,
        reason: 'waits',
      }),
    };
    const s = setup({ candidates: twoHigh(), items: [held], head: 7 });
    expect(await selectAfter(THRESHOLD, s)).toMatchObject({ found: true, taskId: 20 });
  });

  test('order=created still promotes an aged high ahead of the DB order', async () => {
    const s = setup({
      candidates: [
        { id: 20, priority: 'low' },
        { id: 21, priority: 'high' },
      ],
      items: [],
    });
    const run = () => selectNextTask(s.prisma as unknown as PrismaClient, 1, 'created', [], 0);
    expect(await run()).toMatchObject({ taskId: 20 });
    now += THRESHOLD;
    expect(await run()).toMatchObject({ taskId: 21 });
  });
});

describe('selectNextTask — a returning park that has itself aged does not outrank an aged waiter', () => {
  // Every listed task is noted at t0 and evaluated THRESHOLD later, so all of them are aged.
  type Row = { id: number; priority: string };
  const cases: Array<{ name: string; rows: Row[]; parks: number[]; expected: number }> = [
    {
      name: 'urgent park and high waiter, both aged → the waiter',
      rows: [
        { id: 20, priority: 'urgent' },
        { id: 21, priority: 'high' },
      ],
      parks: [20],
      expected: 21,
    },
    {
      name: 'high park (older) and high waiter, both aged → the waiter',
      rows: [
        { id: 20, priority: 'high' },
        { id: 21, priority: 'high' },
      ],
      parks: [20],
      expected: 21,
    },
    {
      name: 'several urgent parks released one after another, aged high waiter → the waiter',
      rows: [
        { id: 20, priority: 'urgent' },
        { id: 22, priority: 'urgent' },
        { id: 21, priority: 'high' },
      ],
      parks: [20, 22],
      expected: 21,
    },
    {
      name: 'only parks are left → the first park (1600 unchanged)',
      rows: [
        { id: 20, priority: 'urgent' },
        { id: 22, priority: 'high' },
      ],
      parks: [20, 22],
      expected: 20,
    },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const s = setup({ candidates: c.rows, items: c.parks.map(releasedPark) });
      noteCandidatesSeen(1, c.rows);
      now += THRESHOLD;
      expect(await s.select()).toMatchObject({ found: true, taskId: c.expected });
    });
  }

  test('the waiter has not aged yet → the aged park still goes first', async () => {
    const rows = [
      { id: 20, priority: 'high' },
      { id: 21, priority: 'high' },
    ];
    const s = setup({ candidates: rows, items: [releasedPark(20)] });
    noteCandidatesSeen(1, [rows[0]!]);
    now += THRESHOLD;
    expect(await s.select()).toMatchObject({ found: true, taskId: 20 });
  });
});

describe('wait clock and records', () => {
  test('a second sighting never moves the start; leaving the list forgets the wait', () => {
    noteCandidatesSeen(1, [{ id: 5, priority: 'high' }]);
    now += 1000;
    noteCandidatesSeen(1, [{ id: 5, priority: 'high' }]);
    expect(listWaiting(1)[0]?.waitedMs).toBe(1000);
    noteCandidatesSeen(1, []);
    expect(listWaiting(1)).toEqual([]);
  });

  test('the threshold has a 60 s floor and reads the env', () => {
    process.env.AUTO_RUN_PRIORITY_AGING_MS = '10';
    expect(agingThresholdMs()).toBe(60_000);
    process.env.AUTO_RUN_PRIORITY_AGING_MS = '120000';
    expect(agingThresholdMs()).toBe(120_000);
  });

  test('head_not_evaluated records reason and waiting tasks, once per interval; nothing waiting = silent', () => {
    recordHeadSkipped(1, 'delegated_companion', []);
    expect(events).toHaveLength(0);
    noteCandidatesSeen(1, [{ id: 5, priority: 'urgent' }]);
    const waiting = listWaiting(1);
    recordHeadSkipped(1, 'delegated_companion', waiting);
    recordHeadSkipped(1, 'delegated_companion', waiting);
    recordHeadSkipped(1, 'per_theme_limit', waiting);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      cause: 'head_not_evaluated',
      reason: 'delegated_companion',
      waiting: [{ task: 5, aged: false }],
    });
    now += 300_000;
    recordHeadSkipped(1, 'delegated_companion', listWaiting(1));
    expect(events).toHaveLength(3);
  });

  test('a demoted task stops aging as high; aged_not_started is throttled', () => {
    noteCandidatesSeen(1, [{ id: 5, priority: 'high' }]);
    noteCandidatesSeen(1, [{ id: 5, priority: 'low' }]);
    expect(listWaiting(1)).toEqual([]);
    noteCandidatesSeen(1, [{ id: 6, priority: 'high' }]);
    recordAgedOutcome(1, [6], 7, []);
    recordAgedOutcome(1, [6], 7, []);
    expect(events).toHaveLength(1);
    now += 300_000;
    recordAgedOutcome(1, [6], 7, []);
    expect(events).toHaveLength(2);
  });
});
