/**
 * auto-run-selection.parked.test
 *
 * Task 1600, selection side: a slot goes only to a task that can progress.
 * A parked candidate whose wait still holds is passed over even at the head
 * of the order (before the fix it was selected again and its parked item sat
 * in the slot, never dispatched). When every candidate still waits the slot
 * stays free without going idle (`parallel_conflict`, never `all_done`).
 * Once the wait ends — the opponent left every slot, the PR closed, the
 * operator hold expired — the task is selected again: its mark is cleared and
 * the re-check mark written, workflowStatus untouched.
 */
import { describe, expect, test } from 'bun:test';
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { selectNextTask } from './auto-run-selection';
import { buildParkResult, isParkedResult, type ParkMark } from './parallel/parked-mark';
import {
  setupParkedSelection as setup,
  recheckClientForSelection,
  type FakeQueueItem,
} from './parallel/__tests__/fake-park-db.test-support';
import type { ParallelFilter } from './parallel/parallel-types';
import { guardParallelRecheck } from './parallel/recheck/recheck-gate';
import { parkAndReleaseSlot } from './parallel/park-release';

const T0 = Date.now();
const mark = (over: Partial<ParkMark> = {}): ParkMark => ({
  kind: 'recheck',
  peerTaskIds: [7],
  peerPrNumbers: [],
  files: ['rapitas-backend/a.ts'],
  since: new Date(T0 - 60_000).toISOString(),
  until: null,
  reason: 'parallel re-check waits on task 7',
  ...over,
});

const parkedItem = (taskId: number, m: ParkMark = mark()): FakeQueueItem => ({
  id: taskId * 10,
  taskId,
  themeId: 1,
  status: 'queued',
  result: buildParkResult(m),
});

describe('selectNextTask — a parked candidate that still waits is passed over', () => {
  test('他テーマ照会失敗でも待機印を消さず、次の候補を選ぶ', async () => {
    const { db, select } = setup({
      candidates: [
        { id: 20, priority: 'high' },
        { id: 21, priority: 'low' },
      ],
      items: [parkedItem(20)],
    });
    db.prisma.themeAutoRun.findMany = async () => {
      throw new Error('相手照会失敗');
    };
    expect(await select()).toMatchObject({ found: true, taskId: 21 });
    expect(isParkedResult(db.items[0]!.result)).toBe(true);
    expect(db.transitions).toHaveLength(0);
  });
  test('head of the order still waiting on a running opponent → the next candidate is chosen', async () => {
    const { select } = setup({
      candidates: [
        { id: 20, priority: 'high' },
        { id: 21, priority: 'low' },
      ],
      items: [parkedItem(20)],
      head: 7,
    });
    const result = await select();
    expect(result).toMatchObject({ found: true, taskId: 21 });
    expect(result.rejected).toEqual([
      expect.objectContaining({ taskId: 20, reason: 'parked_still_held' }),
    ]);
  });

  test('every candidate still waits → nothing is chosen and the theme does not go idle', async () => {
    const { select } = setup({
      candidates: [{ id: 20, priority: 'high' }],
      items: [parkedItem(20)],
      head: 7,
    });
    const result = await select();
    expect(result).toMatchObject({ found: false, reason: 'parallel_conflict' });
  });

  test('an opponent still queued in another theme on the same repository keeps it waiting', async () => {
    const { select } = setup({
      candidates: [
        { id: 20, priority: 'high' },
        { id: 21, priority: 'low' },
      ],
      items: [parkedItem(20), { id: 70, taskId: 7, themeId: 49, status: 'queued', result: null }],
      peerRuns: [{ themeId: 49, currentTaskId: null, companionTasksJson: '[]' }],
    });
    expect(await select()).toMatchObject({ found: true, taskId: 21 });
  });

  test('a parallel filter refusal (import relation) and a parked wait are both skipped', async () => {
    const { select } = setup({
      candidates: [
        { id: 20, priority: 'high' },
        { id: 21, priority: 'medium' },
        { id: 22, priority: 'low' },
      ],
      items: [parkedItem(20)],
      head: 7,
    });
    const filter: ParallelFilter = async (c) =>
      c.id === 21 ? { ok: false, reason: 'import_relation', detail: '21 imports 7' } : { ok: true };
    const result = await select(filter);
    expect(result).toMatchObject({ found: true, taskId: 22 });
    expect(result.rejected?.map((r) => r.reason).sort()).toEqual([
      'import_relation',
      'parked_still_held',
    ]);
  });

  test('all candidates overlap an open PR (non-strict): the fallback never picks a waiting one', async () => {
    const { prisma } = setup({
      candidates: [
        { id: 20, priority: 'high', status: 'todo' },
        { id: 21, priority: 'low', status: 'todo' },
      ],
      items: [parkedItem(20)],
      head: 7,
    });
    const result = await selectNextTask(
      prisma as unknown as PrismaClient,
      1,
      'priority',
      [],
      0,
      null,
      {
        openPrFiles: ['rapitas-backend/a.ts'],
        getPlanFiles: async () => ['rapitas-backend/a.ts'],
      },
    );
    expect(result).toMatchObject({ found: true, taskId: 21 });
  });

  test('an open PR keeps an overlap wait; an operator hold keeps it until `until`', async () => {
    const overlap = setup({
      candidates: [{ id: 20, priority: 'high' }],
      items: [parkedItem(20, mark({ kind: 'overlap', peerTaskIds: [], peerPrNumbers: [900] }))],
      openPrs: [900],
    });
    expect(await overlap.select()).toMatchObject({ found: false, reason: 'parallel_conflict' });
    const operator = setup({
      candidates: [{ id: 20, priority: 'high' }],
      items: [
        parkedItem(
          20,
          mark({ kind: 'operator', peerTaskIds: [], until: new Date(T0 + 600_000).toISOString() }),
        ),
      ],
    });
    expect(await operator.select()).toMatchObject({ found: false, reason: 'parallel_conflict' });
  });
});

describe('selectNextTask — a parked candidate whose wait ended is selected again', () => {
  test('解除後に相手が再入場したら実装前の確認で再保留し枠を返す', async () => {
    const { db, prisma, select } = setup({
      candidates: [{ id: 20, priority: 'high' }],
      items: [parkedItem(20)],
    });
    expect(await select()).toMatchObject({ found: true, taskId: 20 });
    expect(db.items[0]!.result).toBeNull();
    db.runs[0]!.currentTaskId = 7;
    db.runs[0]!.companionTasksJson = JSON.stringify([{ taskId: 20, since: 1 }]);
    db.items[0]!.status = 'running';
    const client = recheckClientForSelection({ db, prisma });
    const gate = await guardParallelRecheck(
      20,
      { role: 'implementer', nextStatus: 'in_progress' } as never,
      { themeId: 1, theme: { workingDirectory: null } },
      'plan_approved',
      'standard',
      {
        getPrisma: async () => client,
        readArtifact: async () => '- `rapitas-backend/a.ts`',
      },
    );
    expect(gate).toMatchObject({
      done: true,
      result: { holdKind: 'recheck', holdPeerTaskIds: [7] },
    });
    if (!gate.done) throw new Error('再保留されていない');
    expect(
      await parkAndReleaseSlot(
        client as unknown as PrismaClient,
        {
          taskId: 20,
          itemId: 200,
          themeId: 1,
          workflowStatus: 'plan_approved',
          fromStatuses: ['running'],
          mark: mark({ peerTaskIds: gate.result.holdPeerTaskIds }),
        },
        { afterRelease: () => {} },
      ),
    ).toBe('parked');
    expect(isParkedResult(db.items[0]!.result)).toBe(true);
    expect(JSON.parse(db.runs[0]!.companionTasksJson ?? '[]')).toEqual([]);
  });
  test('the opponent left every slot → selected, mark cleared, re-check mark written', async () => {
    const { db, select, taskWrites } = setup({
      candidates: [
        { id: 20, priority: 'high' },
        { id: 21, priority: 'low' },
      ],
      items: [parkedItem(20)],
      head: null,
    });
    expect(await select()).toMatchObject({ found: true, taskId: 20 });
    expect(db.items[0]!.status).toBe('queued');
    expect(isParkedResult(db.items[0]!.result)).toBe(false);
    expect(db.transitions).toEqual([
      expect.objectContaining({
        taskId: 20,
        cause: 'parallel_recheck_pending',
        fromStatus: 'plan_approved',
        toStatus: 'plan_approved',
      }),
    ]);
    // Neither status nor workflowStatus is written.
    expect(taskWrites).toEqual([]);
  });

  test('the PR was merged → an overlap wait ends without a re-check mark', async () => {
    const { db, select } = setup({
      candidates: [{ id: 20, priority: 'high' }],
      items: [parkedItem(20, mark({ kind: 'overlap', peerTaskIds: [], peerPrNumbers: [900] }))],
      openPrs: [],
    });
    expect(await select()).toMatchObject({ found: true, taskId: 20 });
    expect(db.items[0]!.result).toBeNull();
    expect(db.transitions).toEqual([]);
  });

  test('an expired operator hold ends', async () => {
    const { select } = setup({
      candidates: [{ id: 20, priority: 'high' }],
      items: [
        parkedItem(
          20,
          mark({ kind: 'operator', peerTaskIds: [], until: new Date(T0 - 1_000).toISOString() }),
        ),
      ],
    });
    expect(await select()).toMatchObject({ found: true, taskId: 20 });
  });

  test('another selector cleared the mark first → the next candidate is chosen', async () => {
    const { db, select } = setup({
      candidates: [
        { id: 20, priority: 'high' },
        { id: 21, priority: 'low' },
      ],
      items: [parkedItem(20)],
    });
    const original = db.prisma.workflowQueueItem.updateMany;
    db.prisma.workflowQueueItem.updateMany = async (a) =>
      a.data.result === null ? { count: 0 } : original(a);
    const result = await select();
    expect(result).toMatchObject({ found: true, taskId: 21 });
    expect(result.rejected).toEqual([
      expect.objectContaining({ taskId: 20, reason: 'parked_claim_lost' }),
    ]);
  });

  test('a failed re-check mark write keeps the task parked and out of the slot', async () => {
    const { db, select } = setup({
      candidates: [{ id: 20, priority: 'high' }],
      items: [parkedItem(20)],
    });
    db.prisma.workflowTransition.create = async () => {
      throw new Error('db down');
    };
    expect(await select()).toMatchObject({ found: false, reason: 'parallel_conflict' });
    expect(isParkedResult(db.items[0]!.result)).toBe(true);
  });

  test('an unreadable queue refuses every candidate rather than re-selecting a parked one', async () => {
    const { db, select } = setup({
      candidates: [{ id: 20, priority: 'high' }],
      items: [parkedItem(20)],
    });
    db.prisma.workflowQueueItem.findMany = async () => {
      throw new Error('db down');
    };
    expect(await select()).toMatchObject({ found: false, reason: 'parallel_conflict' });
  });
});
