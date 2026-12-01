/**
 * park-release.test
 *
 * Task 1600: a task held before its implementer gives its slot back — head or
 * companion — while its item stays `queued` with a mark and one
 * `theme_slot_parked` row records who it waits on. The task row is never
 * written (no `task` model exists in the fake, so a write would throw).
 */
import { describe, expect, test } from 'bun:test';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { parkAndReleaseSlot, THEME_SLOT_PARKED_CAUSE } from '../park-release';
import { isParkedResult, parseParkResult, type ParkMark } from '../parked-mark';
import { fakeParkDb, type FakeQueueItem } from './fake-park-db.test-support';
import { runningRow } from './fake-theme-auto-run.test-support';

const mark: ParkMark = {
  kind: 'recheck',
  peerTaskIds: [7],
  peerPrNumbers: [],
  files: ['rapitas-backend/a.ts'],
  since: '2026-11-28T11:24:00.000Z',
  until: null,
  reason: 'parallel re-check waits on task 7',
};
const input = (over: Record<string, unknown> = {}) => ({
  taskId: 20,
  themeId: 1,
  itemId: 200,
  workflowStatus: 'plan_approved',
  mark,
  fromStatuses: ['running'],
  ...over,
});
const item = (status: string): FakeQueueItem => ({
  id: 200,
  taskId: 20,
  themeId: 1,
  status,
  result: null,
});

function setup(head: number | null, companions: number[], status = 'running') {
  const db = fakeParkDb({
    runs: [
      runningRow({
        themeId: 1,
        currentTaskId: head,
        companionTasksJson: JSON.stringify(companions.map((taskId) => ({ taskId, since: 1 }))),
      }),
    ],
    items: [item(status)],
  });
  const kicked: number[] = [];
  const run = (over: Record<string, unknown> = {}) =>
    parkAndReleaseSlot(db.prisma as unknown as PrismaClient, input(over) as never, {
      afterRelease: (t) => {
        kicked.push(t);
      },
    });
  return { db, run, kicked };
}

describe('parkAndReleaseSlot', () => {
  test('head: the slot is freed, the item stays queued with the mark, one parked row', async () => {
    const { db, run, kicked } = setup(20, []);
    expect(await run()).toBe('parked');
    expect(db.runs[0]!.currentTaskId).toBeNull();
    expect(db.items[0]!.status).toBe('queued');
    expect(isParkedResult(db.items[0]!.result)).toBe(true);
    expect(parseParkResult(db.items[0]!.result)).toEqual(mark);
    const rows = db.transitions.filter((t) => t.cause === THEME_SLOT_PARKED_CAUSE);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ fromStatus: 'plan_approved', toStatus: 'plan_approved' });
    expect(JSON.parse(rows[0]!.metadata as string)).toMatchObject({
      themeId: 1,
      kind: 'recheck',
      peerTaskIds: [7],
      files: ['rapitas-backend/a.ts'],
    });
    expect(kicked).toEqual([1]);
  });

  test('head with a companion: the companion is promoted, the parked task is gone', async () => {
    const { db, run } = setup(20, [21]);
    expect(await run()).toBe('parked');
    expect(db.runs[0]!.currentTaskId).toBe(21);
    expect(JSON.parse(db.runs[0]!.companionTasksJson ?? '[]')).toEqual([]);
  });

  test('companion: only its own slot is freed', async () => {
    const { db, run } = setup(10, [20]);
    expect(await run()).toBe('parked');
    expect(db.runs[0]!.currentTaskId).toBe(10);
    expect(JSON.parse(db.runs[0]!.companionTasksJson ?? '[]')).toEqual([]);
  });

  test('a stop that cancelled the item first wins: no mark, the slot is kept', async () => {
    const { db, run, kicked } = setup(20, [], 'cancelled');
    expect(await run()).toBe('not_queued');
    expect(db.items[0]!.result).toBeNull();
    expect(db.runs[0]!.currentTaskId).toBe(20);
    expect(kicked).toEqual([]);
  });

  test('a task in no slot is unparked again so the legacy re-queue applies', async () => {
    const { db, run } = setup(10, []);
    expect(await run()).toBe('not_member');
    expect(db.items[0]!.status).toBe('queued');
    expect(db.items[0]!.result).toBeNull();
    expect(db.transitions).toEqual([]);
  });

  test('a stop after the park cancels the parked item like any queued one', async () => {
    const { db, run } = setup(20, []);
    await run();
    const prisma = db.prisma as unknown as PrismaClient;
    await prisma.workflowQueueItem.updateMany({
      where: { taskId: 20, status: { in: ['queued', 'running', 'waiting_approval'] } },
      data: { status: 'cancelled' },
    });
    expect(db.items[0]!.status).toBe('cancelled');
  });

  test('parking twice: the second call finds no running item and changes nothing', async () => {
    const { db, run } = setup(20, []);
    expect(await run()).toBe('parked');
    expect(await run()).toBe('not_queued');
    expect(db.transitions).toHaveLength(1);
  });
});
