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
import {
  OPERATOR_RELEASE_CAUSE,
  parkAndReleaseSlot,
  releaseThemeSlotByOperator,
  THEME_SLOT_PARKED_CAUSE,
} from '../park-release';
import { selectNextTask } from '../../auto-run-selection';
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

  test('操作経路の枠書込み失敗は巻き戻し、同じ要求で再試行できる', async () => {
    const { db, run } = setup(20, []);
    const update = db.prisma.themeAutoRun.updateMany;
    db.prisma.themeAutoRun.updateMany = async () => {
      throw new Error('枠の保存失敗');
    };
    await expect(run({ actor: 'user' })).rejects.toThrow('枠の保存失敗');
    expect(db.items[0]!.result).toBeNull();
    expect(db.items[0]!.status).toBe('running');
    expect(db.runs[0]!.currentTaskId).toBe(20);
    db.prisma.themeAutoRun.updateMany = update;
    expect(await run({ actor: 'user' })).toBe('parked');
    expect(db.runs[0]!.currentTaskId).toBeNull();
  });
});

describe('releaseThemeSlotByOperator — an operator frees the slot without ending the task', () => {
  // Real time: the selection judges `until` against the clock.
  const NOW = new Date();
  const UNTIL = new Date(NOW.getTime() + 30 * 60_000).toISOString();
  function operatorSetup(opts: { head: number | null; item?: Partial<FakeQueueItem> | null }) {
    const db = fakeParkDb({
      runs: [runningRow({ themeId: 1, currentTaskId: opts.head, companionTasksJson: '[]' })],
      items: opts.item === null ? [] : [{ ...item('queued'), ...opts.item }],
    });
    const taskWrites: unknown[] = [];
    const prisma = {
      ...db.prisma,
      task: {
        findUnique: async (a: { where: { id: number } }) =>
          a.where.id === 20 ? { themeId: 1, workflowStatus: 'plan_approved' } : null,
        findMany: async () => [
          {
            id: 20,
            status: 'in-progress',
            workflowStatus: 'plan_approved',
            priority: 'high',
            createdAt: new Date(0),
            complexityScore: null,
          },
        ],
        count: async () => 0,
        update: async (a: unknown) => taskWrites.push(a),
        updateMany: async (a: unknown) => taskWrites.push(a),
      },
      userSettings: { findFirst: async () => ({ autoRunMaxConcurrency: 2 }) },
    } as unknown as PrismaClient;
    const release = (taskId = 20) =>
      releaseThemeSlotByOperator(
        prisma,
        taskId,
        { reason: '1590 が保留のまま2件目を占めている', source: 'operator' },
        { afterRelease: () => {}, now: () => NOW },
      );
    return { db, prisma, release, taskWrites };
  }

  test('the slot is freed, the reason is recorded, and status/workflowStatus are untouched', async () => {
    const { db, release, taskWrites } = operatorSetup({ head: 20 });
    expect(await release()).toEqual({
      ok: true,
      themeId: 1,
      until: UNTIL,
    });
    expect(db.runs[0]!.currentTaskId).toBeNull();
    expect(db.items[0]!.status).toBe('queued');
    expect(parseParkResult(db.items[0]!.result)).toMatchObject({
      kind: 'operator',
      until: UNTIL,
    });
    expect(taskWrites).toEqual([]);
    expect(db.transitions).toHaveLength(1);
    expect(db.transitions[0]).toMatchObject({
      actor: 'user',
      cause: OPERATOR_RELEASE_CAUSE,
      fromStatus: 'plan_approved',
      toStatus: 'plan_approved',
    });
    expect(JSON.parse(db.transitions[0]!.metadata as string)).toMatchObject({
      reason: '1590 が保留のまま2件目を占めている',
      source: 'operator',
    });
  });

  test('right after the release, selection does not pick the task again', async () => {
    const { prisma, release } = operatorSetup({ head: 20 });
    await release();
    expect(await selectNextTask(prisma, 1, 'priority', [])).toMatchObject({
      found: false,
      reason: 'parallel_conflict',
    });
  });

  test('a task with no theme row is not_found; a task in no slot is not_in_slot', async () => {
    expect(await operatorSetup({ head: 20 }).release(404)).toEqual({
      ok: false,
      reason: 'not_found',
    });
    const other = operatorSetup({ head: 99 });
    expect(await other.release()).toEqual({ ok: false, reason: 'not_in_slot' });
    expect(other.db.items[0]!.result).toBeNull();
    expect(await operatorSetup({ head: 20, item: null }).release()).toEqual({
      ok: false,
      reason: 'not_in_slot',
    });
  });

  test('a running item is refused, so no implementer ever runs without a slot', async () => {
    const { db, release } = operatorSetup({ head: 20, item: { status: 'running' } });
    expect(await release()).toEqual({ ok: false, reason: 'running' });
    expect(db.runs[0]!.currentTaskId).toBe(20);
    expect(db.items[0]!.result).toBeNull();
  });

  test('an item that is already parked is left as it is', async () => {
    const parked = JSON.stringify({ parked: { ...mark } });
    const { db, release } = operatorSetup({ head: 20, item: { result: parked } });
    expect(await release()).toEqual({ ok: false, reason: 'already_parked' });
    expect(db.items[0]!.result).toBe(parked);
  });

  test('同時操作で先発の待機印と理由を後発が消さない', async () => {
    const { db, release, prisma } = operatorSetup({ head: 20 });
    const results = await Promise.all([release(), release()]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(isParkedResult(db.items[0]!.result)).toBe(true);
    expect(db.transitions).toHaveLength(1);
    expect(await selectNextTask(prisma, 1, 'priority', [], 0)).toMatchObject({ found: false });
  });

  test('監査保存失敗は成功にせず、枠と印を戻して再試行できる', async () => {
    const { db, release } = operatorSetup({ head: 20 });
    const create = db.prisma.workflowTransition.create;
    db.prisma.workflowTransition.create = async () => {
      throw new Error('監査保存失敗');
    };
    await expect(release()).rejects.toThrow('監査保存失敗');
    expect(db.runs[0]!.currentTaskId).toBe(20);
    expect(db.items[0]!.result).toBeNull();
    expect(db.transitions).toHaveLength(0);
    db.prisma.workflowTransition.create = create;
    expect((await release()).ok).toBe(true);
    expect(db.transitions).toHaveLength(1);
  });
});
