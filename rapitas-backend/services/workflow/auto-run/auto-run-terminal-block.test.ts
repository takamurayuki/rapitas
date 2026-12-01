/**
 * auto-run-terminal-block.test
 *
 * Task 1667: reproduces the task 1597 block (2026-11-30 22:32). The queue item ended `failed`
 * with the completion-gate message while the task was still in-progress / verify_done, nobody
 * was answering and nobody acted, and the task had executed. auto-run then blocked the task
 * without leaving any WorkflowTransition row, so the reason could not be found afterwards.
 * `blocked-task-write` and `auto-run-terminal-block` are deliberately NOT mocked: the row has
 * to come from the real write path.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { PrismaClient } from '../../../generated/prisma-postgres';

const errorLog = mock((..._args: unknown[]) => {});
const testLogger = { info: () => {}, warn: () => {}, error: errorLog, debug: () => {} };
mock.module('../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: testLogger,
  createLogger: () => testLogger,
}));
const cycleEvents: Array<[string, Record<string, unknown>]> = [];
mock.module('../../observability', () => ({
  logCycleEvent: mock((event: string, payload: Record<string, unknown>) => {
    cycleEvents.push([event, payload]);
  }),
}));

type TaskRow = { id: number; status: string; workflowStatus: string | null; updatedAt: Date };
type TransitionRow = Record<string, unknown>;
let taskRow: TaskRow | null = null;
let transitions: TransitionRow[] = [];
let createFails = false;

mock.module('../../task/task-resolver', () => ({
  resolveTaskWorkflowState: mock(async () => (taskRow ? { ...taskRow } : null)),
}));
mock.module('../workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => ({ enqueue: mock(async () => ({})) }) },
  isTaskTerminalForQueue: (t: { status: string; workflowStatus?: string | null } | null) =>
    !!t && (t.status === 'done' || t.workflowStatus === 'completed'),
}));
mock.module('./auto-run-hold-check', () => ({
  readAutoRunHold: mock(async () => ({ held: false })),
}));
mock.module('./auto-run-selection', () => ({
  COOLDOWN_MS: 0,
  isAwaitingUserAnswer: mock(async () => false),
}));
mock.module('./queue-wait-exemption', () => ({ liveOrQueuedBehind: mock(async () => false) }));
mock.module('./requeue-if-never-executed', () => ({
  requeueIfNeverExecuted: mock(async () => false),
}));
const releaseThemeSlotMock = mock(async () => 'head_removed');
mock.module('./parallel/theme-active-set', () => ({
  releaseThemeSlot: releaseThemeSlotMock,
  retrackThemeSlot: mock(async () => {}),
}));
mock.module('./auto-run-notifications', () => ({
  notifyAwaitingUserAnswer: mock(async () => {}),
  notifyTaskSkipped: mock(async () => {}),
  notifyTaskVanished: mock(async () => {}),
}));
mock.module('./auto-run-terminal-current', () => ({
  isCancelledCurrent: () => false,
  releaseCancelledCurrent: mock(async () => {}),
}));
mock.module('./auto-run-lifecycle', () => ({ broadcastAutoRunUpdateImpl: mock(() => {}) }));
const selectNextMock = mock(async () => {});
mock.module('./auto-run-advance-select', () => ({ selectAndEnqueueNextTask: selectNextMock }));
mock.module('./auto-run-recovery-history', () => ({
  hasRunawayCancelLoop: mock(async () => false),
  userActedAfter: mock(async () => false),
}));
mock.module('../awaiting-ci-lookup', () => ({
  isTaskAwaitingCi: mock(async () => false),
  readTaskAwaitingCi: mock(async () => false),
  isQueueItemHandedBack: mock(async () => false),
  isItemStillOwned: mock(async () => true),
  listAwaitingCi: mock(async () => []),
}));

const GATE_MESSAGE =
  'verify.md was saved, but the task did not pass the completion gate. Check commit/PR/merge automation results.';
let terminalItem: Record<string, unknown> | null = null;

/** A fake database whose `$transaction` stages writes and discards them when the callback throws. */
function makeTx(draft: { task: TaskRow | null; rows: TransitionRow[] }) {
  return {
    task: {
      findUnique: async () => (draft.task ? { ...draft.task } : null),
      update: async ({ where, data }: { where: Record<string, unknown>; data: TaskRow }) => {
        const row = draft.task;
        const matches =
          !!row &&
          Object.entries(where).every(([k, v]) =>
            v instanceof Date
              ? (row[k as keyof TaskRow] as Date)?.getTime() === v.getTime()
              : row[k as keyof TaskRow] === v,
          );
        if (!matches) throw new Error('Record to update not found');
        draft.task = { ...row, ...data };
        return { ...draft.task };
      },
    },
    workflowTransition: {
      create: async ({ data }: { data: TransitionRow }) => {
        if (createFails) throw new Error('transition insert failed');
        draft.rows.push(data);
        return data;
      },
      findFirst: async () => draft.rows[draft.rows.length - 1] ?? null,
    },
  };
}
// Non-transactional writes commit immediately (the pre-fix `writeBlockedTask` path uses these).
const direct = { task: null as TaskRow | null, rows: [] as TransitionRow[] };
const directTask = {
  findUnique: async () => makeTx({ task: taskRow, rows: transitions }).task.findUnique(),
  update: async (args: { where: Record<string, unknown>; data: TaskRow }) => {
    direct.task = taskRow;
    const updated = await makeTx(direct).task.update(args);
    taskRow = direct.task;
    return updated;
  },
};
const prisma = {
  task: directTask,
  workflowQueueItem: { findFirst: mock(async () => terminalItem) },
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    const draft = { task: taskRow ? { ...taskRow } : null, rows: [...transitions] };
    const result = await fn(makeTx(draft));
    taskRow = draft.task;
    transitions = draft.rows;
    return result;
  },
} as unknown as PrismaClient;

const { resolveCurrentTaskOutcome } = await import('./auto-run-resolve-outcome');

beforeEach(() => {
  errorLog.mockClear();
  releaseThemeSlotMock.mockClear();
  selectNextMock.mockClear();
  cycleEvents.length = 0;
  transitions = [];
  createFails = false;
  taskRow = {
    id: 1597,
    status: 'in-progress',
    workflowStatus: 'verify_done',
    updatedAt: new Date('2026-11-30T13:31:00Z'),
  };
  terminalItem = {
    id: 9001,
    status: 'failed',
    currentPhase: 'verify_done',
    errorMessage: GATE_MESSAGE,
    completedAt: new Date('2026-11-30T13:32:00Z'),
  };
});

describe('task 1597 — auto-run blocks a failed queue item', () => {
  test('the block leaves exactly one transition row carrying the cause and the gate message', async () => {
    await resolveCurrentTaskOutcome(prisma, 1, 1597, 'priority', 1, new Map());

    expect(taskRow?.status).toBe('blocked');
    expect(transitions).toHaveLength(1);
    const row = transitions[0];
    expect(row.cause).toBe('auto_run_item_failed');
    expect(row.actor).toBe('system');
    expect(row.phase).toBe('auto_run');
    expect(row.toStatus).toBe('verify_done');
    const metadata = JSON.parse(String(row.metadata));
    expect(metadata.reason).toBe(GATE_MESSAGE);
    expect(metadata.taskStatusTo).toBe('blocked');
    expect(metadata.queueItemId).toBe(9001);
    expect(cycleEvents.find(([e]) => e === 'task.blocked')?.[1]).toMatchObject({
      blocked: true,
      cause: 'failed',
    });
    expect(selectNextMock).toHaveBeenCalledTimes(1);
  });

  test('a failed transition write leaves no block, logs an error and still frees the slot', async () => {
    createFails = true;
    await resolveCurrentTaskOutcome(prisma, 1, 1597, 'priority', 1, new Map());

    expect(taskRow?.status).toBe('in-progress');
    expect(transitions).toHaveLength(0);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(cycleEvents.find(([e]) => e === 'task.blocked')?.[1]).toMatchObject({
      blocked: false,
      cause: 'block_write_failed',
    });
    expect(releaseThemeSlotMock).toHaveBeenCalledTimes(1);
  });
});

describe('blockFailedCurrentTask', () => {
  const input = () => ({
    themeId: 1,
    taskId: 1597,
    status: 'in-progress',
    workflowStatus: 'verify_done' as string | null,
    terminalItem: terminalItem as never,
    errMsg: GATE_MESSAGE,
  });

  test('a user answer between the snapshot and the write (workflowStatus moved) blocks nothing', async () => {
    const { blockFailedCurrentTask } = await import('./auto-run-terminal-block');
    taskRow = { ...taskRow!, status: 'todo', workflowStatus: 'draft' };
    expect(await blockFailedCurrentTask(prisma, input())).toBe(false);
    expect(taskRow?.status).toBe('todo');
    expect(transitions).toHaveLength(0);
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  test('a concurrent writer that bumped updatedAt wins: no block, no row', async () => {
    const { blockFailedCurrentTask } = await import('./auto-run-terminal-block');
    const racing = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        const draft = { task: taskRow ? { ...taskRow } : null, rows: [...transitions] };
        const tx = makeTx(draft);
        const read = tx.task.findUnique;
        tx.task.findUnique = async () => {
          const seen = await read();
          draft.task = { ...draft.task!, updatedAt: new Date(Date.now() + 120_000) };
          return seen;
        };
        const result = await fn(tx);
        taskRow = draft.task;
        transitions = draft.rows;
        return result;
      },
    } as unknown as PrismaClient;
    expect(await blockFailedCurrentTask(racing, input())).toBe(false);
    expect(taskRow?.status).toBe('in-progress');
    expect(transitions).toHaveLength(0);
  });

  test('no queue item message falls back to the generic text, still recorded as the reason', async () => {
    const { blockFailedCurrentTask, AUTO_RUN_ITEM_FAILED_CAUSE } =
      await import('./auto-run-terminal-block');
    const ok = await blockFailedCurrentTask(prisma, {
      ...input(),
      terminalItem: null,
      errMsg: 'Task 1597 failed or was blocked',
    });
    expect(ok).toBe(true);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].cause).toBe(AUTO_RUN_ITEM_FAILED_CAUSE);
    expect(JSON.parse(String(transitions[0].metadata)).reason).toBe(
      'Task 1597 failed or was blocked',
    );
  });

  test('a null workflowStatus snapshot is matched as null, not dropped from the condition', async () => {
    const { blockFailedCurrentTask } = await import('./auto-run-terminal-block');
    taskRow = { ...taskRow!, workflowStatus: null };
    expect(await blockFailedCurrentTask(prisma, { ...input(), workflowStatus: null })).toBe(true);
    expect(transitions[0].toStatus).toBe('in-progress');
    taskRow = { ...taskRow!, status: 'in-progress', workflowStatus: 'draft' };
    expect(await blockFailedCurrentTask(prisma, { ...input(), workflowStatus: null })).toBe(false);
    expect(transitions).toHaveLength(1);
  });

  test('another path blocked the task after the snapshot: no second hold, no second row', async () => {
    const { blockFailedCurrentTask } = await import('./auto-run-terminal-block');
    taskRow = { ...taskRow!, status: 'blocked' };
    transitions = [{ cause: 'verify_pr_not_created' }];
    expect(await blockFailedCurrentTask(prisma, input())).toBe(false);
    expect(transitions).toHaveLength(1);
  });

  test('an empty queue error still records the generic reason instead of failing the hold', async () => {
    const { blockFailedCurrentTask } = await import('./auto-run-terminal-block');
    expect(await blockFailedCurrentTask(prisma, { ...input(), errMsg: '  ' })).toBe(true);
    expect(taskRow?.status).toBe('blocked');
    expect(JSON.parse(String(transitions[0].metadata)).reason).toBe(
      'Task 1597 failed or was blocked',
    );
  });

  test('called twice for the same failure: the second call finds the task moved and adds nothing', async () => {
    const { blockFailedCurrentTask } = await import('./auto-run-terminal-block');
    expect(await blockFailedCurrentTask(prisma, input())).toBe(true);
    expect(await blockFailedCurrentTask(prisma, input())).toBe(false);
    expect(transitions).toHaveLength(1);
  });
});
