/**
 * workflow-runner-hold-result.test
 *
 * Task 1600: a task held right before its implementer — on a named re-check
 * opponent, an open auto-PR or an unfinished prerequisite — gives its theme slot
 * back (head and companion alike), and its queue item stays `queued` with a
 * parked mark. Before the fix the runner only re-queued the item, so the slot
 * stayed taken. Holds that cannot tell when they end keep the legacy re-queue. CI
 * repair items park like any other (task 1877). A prerequisite refusal never
 * spends a retry (task 1785). The task row is never written (the fake has no
 * `task` model, so a write would throw).
 */
import { describe, expect, test } from 'bun:test';
import type { PrismaClient } from '../../generated/prisma-postgres';
import type { WorkflowAdvanceResult } from './workflow-agent-executor';
import type { QueueItem } from './workflow-queue';
import { settleHeldOrFailedAdvance } from './workflow-runner-hold-result';
import { isParkedResult, parseParkResult } from './auto-run/parallel/parked-mark';
import {
  fakeParkDb,
  type FakeQueueItem,
} from './auto-run/parallel/__tests__/fake-park-db.test-support';
import { runningRow } from './auto-run/parallel/__tests__/fake-theme-auto-run.test-support';

const queueItem = (priority = 50): QueueItem => ({
  id: 200,
  taskId: 20,
  orchestraSessionId: null,
  priority,
  status: 'running',
  currentPhase: 'plan_approved',
  dependencies: [],
  retryCount: 0,
  maxRetries: 3,
  errorMessage: null,
  queuedAt: new Date(0),
  startedAt: new Date(1),
  completedAt: null,
});

const recheckHeld: WorkflowAdvanceResult = {
  success: true,
  skipped: true,
  role: 'implementer',
  status: 'plan_approved',
  held: 'parallel re-check waits on task 7 (file_overlap: a.ts)',
  holdKind: 'recheck',
  holdPeerTaskIds: [7],
  holdFiles: ['rapitas-backend/a.ts'],
};

function setup(opts: {
  head: number | null;
  companions?: number[];
  item?: Partial<FakeQueueItem>;
}) {
  const db = fakeParkDb({
    runs: [
      runningRow({
        themeId: 1,
        currentTaskId: opts.head,
        companionTasksJson: JSON.stringify(
          (opts.companions ?? []).map((taskId) => ({ taskId, since: 1 })),
        ),
      }),
    ],
    items: [{ id: 200, taskId: 20, themeId: 1, status: 'running', result: null, ...opts.item }],
  });
  const writes: Array<{ status: string; extra?: Record<string, unknown> }> = [];
  const retries: number[] = [];
  const events: string[] = [];
  const settle = (result: WorkflowAdvanceResult, item = queueItem()) =>
    settleHeldOrFailedAdvance(
      {
        queue: {
          updateStatus: async (_id, status, extra) => {
            writes.push({ status, extra });
            return true;
          },
          retryIfPossible: async (id) => {
            retries.push(id);
            return 'retried';
          },
        },
        item,
        currentStatus: 'plan_approved',
        broadcast: (_i, _t, event) => events.push(event),
      },
      result,
      {
        prisma: db.prisma as unknown as PrismaClient,
        afterRelease: () => {},
        now: () => new Date('2026-11-28T11:24:00.000Z'),
      },
    );
  return { db, settle, writes, retries, events };
}

const run = (db: ReturnType<typeof fakeParkDb>) => db.runs[0]!;

for (const head of [20, 10]) {
  for (const failures of [1, 3]) {
    test(`枠${head === 20 ? '先頭' : '同伴'}の書込みが${failures}回失敗しても取り出せない印を残さない`, async () => {
      const { db, settle, writes } = setup({ head, companions: head === 20 ? [] : [20] });
      const update = db.prisma.themeAutoRun.updateMany;
      let attempts = 0;
      db.prisma.themeAutoRun.updateMany = async (args) => {
        if (++attempts <= failures) throw new Error('枠の保存失敗');
        return update(args);
      };
      expect(await settle(recheckHeld)).toBe(true);
      expect(attempts).toBe(failures === 1 ? 2 : 3);
      expect(db.items[0]!.status).toBe('queued');
      if (failures === 1) {
        expect(isParkedResult(db.items[0]!.result)).toBe(true);
        expect(run(db).currentTaskId).toBe(head === 20 ? null : 10);
        expect(JSON.parse(run(db).companionTasksJson ?? '[]')).toEqual([]);
        expect(writes).toEqual([]);
        expect(db.transitions).toHaveLength(1);
      } else {
        expect(db.items[0]!.result).toBeNull();
        expect(run(db).currentTaskId).toBe(head);
        expect(JSON.parse(run(db).companionTasksJson ?? '[]')).toEqual(
          head === 20 ? [] : [{ taskId: 20, since: 1 }],
        );
        expect(writes).toEqual([{ status: 'queued', extra: { currentPhase: 'plan_approved' } }]);
        expect(db.transitions).toHaveLength(0);
      }
    });
  }
}

describe('settleHeldOrFailedAdvance — a held head or companion gives its slot back', () => {
  test('head: the slot is freed, the item stays queued with the mark, no re-queue write', async () => {
    const { db, settle, writes } = setup({ head: 20, companions: [30] });
    expect(await settle(recheckHeld)).toBe(true);
    // The companion is promoted to head; task 20 holds no slot any more.
    expect(run(db).currentTaskId).toBe(30);
    expect(JSON.parse(run(db).companionTasksJson ?? '[]')).toEqual([]);
    expect(db.items[0]!.status).toBe('queued');
    expect(isParkedResult(db.items[0]!.result)).toBe(true);
    expect(parseParkResult(db.items[0]!.result)).toMatchObject({
      kind: 'recheck',
      peerTaskIds: [7],
      files: ['rapitas-backend/a.ts'],
    });
    expect(writes).toEqual([]);
    // The hold record is kept: one theme_slot_parked row with the same workflowStatus.
    expect(db.transitions).toHaveLength(1);
    expect(db.transitions[0]).toMatchObject({
      cause: 'theme_slot_parked',
      fromStatus: 'plan_approved',
      toStatus: 'plan_approved',
    });
  });

  test('companion: only its companion entry is removed', async () => {
    const { db, settle } = setup({ head: 10, companions: [20] });
    expect(await settle(recheckHeld)).toBe(true);
    expect(run(db).currentTaskId).toBe(10);
    expect(JSON.parse(run(db).companionTasksJson ?? '[]')).toEqual([]);
    expect(isParkedResult(db.items[0]!.result)).toBe(true);
  });

  test('overlap hold parks with the PR numbers and the ceiling', async () => {
    const { db, settle } = setup({ head: 20 });
    const until = '2026-11-28T11:54:00.000Z';
    await settle({
      ...recheckHeld,
      held: 'open auto-PR still changes #900: a.ts',
      holdKind: 'overlap',
      holdPeerTaskIds: undefined,
      holdPeerPrNumbers: [900],
      holdUntil: until,
    });
    expect(parseParkResult(db.items[0]!.result)).toMatchObject({
      kind: 'overlap',
      peerPrNumbers: [900],
      until,
    });
    expect(run(db).currentTaskId).toBeNull();
  });

  test('a dependency refusal parks instead of retrying to failure', async () => {
    const { db, settle, retries } = setup({ head: 20 });
    expect(
      await settle({
        success: false,
        role: 'implementer',
        status: 'plan_approved',
        error: '前提タスクが未完了',
        holdKind: 'dependency',
      }),
    ).toBe(true);
    expect(retries).toEqual([]);
    expect(parseParkResult(db.items[0]!.result)?.kind).toBe('dependency');
    expect(run(db).currentTaskId).toBeNull();
  });
});

describe('settleHeldOrFailedAdvance — the legacy re-queue stays where a park cannot work', () => {
  test('a hold without a named opponent is re-queued and keeps the slot', async () => {
    const { db, settle, writes } = setup({ head: 20 });
    await settle({ ...recheckHeld, holdKind: undefined, holdPeerTaskIds: undefined });
    expect(writes).toEqual([{ status: 'queued', extra: { currentPhase: 'plan_approved' } }]);
    expect(run(db).currentTaskId).toBe(20);
    expect(db.items[0]!.result).toBeNull();
  });

  test('a task that holds no slot is unparked and re-queued as before', async () => {
    const { db, settle, writes } = setup({ head: 99 });
    await settle(recheckHeld);
    expect(writes).toEqual([{ status: 'queued', extra: { currentPhase: 'plan_approved' } }]);
    expect(isParkedResult(db.items[0]!.result)).toBe(false);
    expect(run(db).currentTaskId).toBe(99);
  });

  test('an item carrying unknown state in result is never parked', async () => {
    const carried = JSON.stringify({ repairResume: {} });
    const { db, settle } = setup({ head: 20, item: { result: carried } });
    await settle(recheckHeld);
    expect(db.items[0]!.result).toBe(carried);
    expect(run(db).currentTaskId).toBe(20);
  });

  test('a stop that cancelled the item first wins: nothing is parked or re-queued', async () => {
    const { db, settle, writes } = setup({ head: 20, item: { status: 'cancelled' } });
    expect(await settle(recheckHeld)).toBe(true);
    expect(db.items[0]!.status).toBe('cancelled');
    expect(writes).toEqual([]);
  });

  test('an unreadable item row falls back to the re-queue', async () => {
    const { db, settle, writes } = setup({ head: 20 });
    (db.prisma.workflowQueueItem as { findFirst: unknown }).findFirst = async () => {
      throw new Error('db down');
    };
    await settle(recheckHeld);
    expect(writes[0]?.status).toBe('queued');
    expect(run(db).currentTaskId).toBe(20);
  });

  test('an ordinary failure still goes through retryIfPossible', async () => {
    const { settle, retries, events } = setup({ head: 20 });
    expect(
      await settle({ success: false, role: 'implementer', status: 'plan_approved', error: 'x' }),
    ).toBe(true);
    expect(retries).toEqual([200]);
    expect(events).toEqual(['execution_retrying']);
  });

  test('a successful advance is not handled here', async () => {
    const { settle } = setup({ head: 20 });
    expect(await settle({ success: true, role: 'implementer', status: 'in_progress' })).toBe(false);
  });
});

describe('settleHeldOrFailedAdvance — a held CI repair gives its slot back (task 1877)', () => {
  test.each([
    ['priority 60', { priority: 60 }, 60],
    [
      'CI 修正の受付',
      { priority: 60, result: JSON.stringify({ ciRepairAdmission: { transitionId: 1 } }) },
      60,
    ],
    ['譲りの印', { result: JSON.stringify({ ciRepairYield: { repairItemId: 1 } }) }, 50],
    ['継続の印', { result: JSON.stringify({ ciRepairContinuation: { transitionId: 1 } }) }, 50],
  ])('%s: parks on a re-check hold, keeping the stored state', async (_name, item, priority) => {
    const { db, settle, writes } = setup({ head: 20, item });
    expect(await settle(recheckHeld, queueItem(priority))).toBe(true);
    expect(writes).toEqual([]);
    expect(parseParkResult(db.items[0]!.result)?.kind).toBe('recheck');
    const before = 'result' in item ? JSON.parse(item.result as string) : {};
    expect(JSON.parse(db.items[0]!.result!)).toMatchObject(before);
    expect(run(db).currentTaskId).toBeNull();
  });
});

describe('settleHeldOrFailedAdvance — a prerequisite refusal never spends a retry', () => {
  const refused: WorkflowAdvanceResult = {
    success: false,
    role: 'implementer',
    status: 'plan_approved',
    error: '前提タスクが未完了',
    holdKind: 'dependency',
  };
  const admission = JSON.stringify({ ciRepairAdmission: { transitionId: 1, attempt: 1 } });

  test.each([
    ['priority 60', { priority: 60 }, 60],
    ['CI 修正の受付', { priority: 60, result: admission }, 60],
    ['譲りの印', { result: JSON.stringify({ ciRepairYield: { repairItemId: 1 } }) }, 50],
    ['継続の印', { result: JSON.stringify({ ciRepairContinuation: { transitionId: 1 } }) }, 50],
  ])('%s: parks, keeping the stored state', async (_name, item, priority) => {
    const { db, settle, retries } = setup({ head: 20, item });
    expect(await settle(refused, queueItem(priority))).toBe(true);
    expect(retries).toEqual([]);
    expect(parseParkResult(db.items[0]!.result)?.kind).toBe('dependency');
    const before = 'result' in item ? JSON.parse(item.result as string) : {};
    expect(JSON.parse(db.items[0]!.result!)).toMatchObject(before);
    expect(run(db).currentTaskId).toBeNull();
  });

  test.each([
    ['themeId の無い項目', { themeId: null }],
    ['別のキーを持つ項目', { result: JSON.stringify({ repairResume: {} }) }],
  ])('%s: re-queued without a mark or a retry', async (_name, item) => {
    const { db, settle, writes, retries, events } = setup({ head: 20, item });
    expect(await settle(refused)).toBe(true);
    expect(retries).toEqual([]);
    expect(writes).toEqual([{ status: 'queued', extra: { currentPhase: 'plan_approved' } }]);
    expect(events).toEqual(['execution_requeued']);
    expect(isParkedResult(db.items[0]!.result)).toBe(false);
  });

  test('a task that holds no slot: re-queued, the other head is left alone', async () => {
    const { db, settle, retries } = setup({ head: 99 });
    expect(await settle(refused)).toBe(true);
    expect(retries).toEqual([]);
    expect(run(db).currentTaskId).toBe(99);
  });

  test('an unreadable item row still spends no retry', async () => {
    const { db, settle, writes, retries } = setup({ head: 20 });
    (db.prisma.workflowQueueItem as { findFirst: unknown }).findFirst = async () => {
      throw new Error('db down');
    };
    expect(await settle(refused)).toBe(true);
    expect(retries).toEqual([]);
    expect(writes[0]?.status).toBe('queued');
  });

  test('settling the same refusal twice parks once', async () => {
    const { db, settle, retries } = setup({ head: 20 });
    await settle(refused);
    const parked = db.items[0]!.result;
    expect(await settle(refused)).toBe(true);
    expect(retries).toEqual([]);
    expect(db.items[0]!.result).toBe(parked);
    expect(db.transitions).toHaveLength(1);
  });
});
