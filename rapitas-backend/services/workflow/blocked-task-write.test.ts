import { describe, test, expect, mock } from 'bun:test';
import * as blockedTaskWrite from './blocked-task-write';

const { writeBlockedTaskWithReason } = blockedTaskWrite;

/** Wraps a task delegate in a client whose transaction passes straight through. */
function passThrough(task: Record<string, unknown>) {
  const workflowTransition = { create: async () => ({}), findFirst: async () => null };
  return { $transaction: async (fn: any) => fn({ task, workflowTransition }) } as never;
}
const hold = { cause: 'c', reason: 'r', actor: 'system' as const, source: 'test' };

test('the reason-less writer is gone', () => {
  expect(Object.keys(blockedTaskWrite)).not.toContain('writeBlockedTask');
});

test('two writers observing the same revision cannot both commit', async () => {
  const observed = new Date(Date.now() + 60_000);
  let revision = observed;
  const update = mock(async ({ where, data }: any) => {
    if (where.updatedAt.getTime() !== revision.getTime()) throw new Error('revision conflict');
    revision = data.updatedAt;
    return data;
  });
  const db = passThrough({ findUnique: mock(async () => ({ updatedAt: observed })), update });
  const results = await Promise.allSettled([
    writeBlockedTaskWithReason(db, {
      taskId: 1,
      ...hold,
      data: { workflowStatus: 'verify_done' },
    }),
    writeBlockedTaskWithReason(db, { taskId: 1, ...hold }),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const rejected = results.filter((r) => r.status === 'rejected');
  expect(rejected).toHaveLength(1);
  expect((rejected[0] as PromiseRejectedResult).reason.message).toBe('revision conflict');
  expect(revision.getTime()).toBe(observed.getTime() + 1);
  expect(update.mock.calls[0][0].data).toMatchObject({
    status: 'blocked',
    workflowStatus: 'verify_done',
  });
});

test('missing or unreadable task cannot produce a blind write', async () => {
  const update = mock(async () => ({}));
  const findUnique = mock(async (): Promise<{ updatedAt: Date } | null> => null);
  const db = passThrough({ findUnique, update });
  await expect(writeBlockedTaskWithReason(db, { taskId: 2, ...hold })).rejects.toThrow(
    'missing task',
  );
  findUnique.mockRejectedValueOnce(new Error('read unavailable'));
  await expect(writeBlockedTaskWithReason(db, { taskId: 2, ...hold })).rejects.toThrow(
    'read unavailable',
  );
  expect(update).not.toHaveBeenCalled();
});

test('caller data cannot override the hold or its revision', async () => {
  const previous = new Date(Date.now() + 60_000);
  const update = mock(async ({ data }: any) => data);
  const db = passThrough({ findUnique: mock(async () => ({ updatedAt: previous })), update });
  await writeBlockedTaskWithReason(db, {
    taskId: 3,
    ...hold,
    data: { status: 'done', updatedAt: new Date(0) },
  });
  const written = update.mock.calls[0][0].data;
  expect(written.status).toBe('blocked');
  expect(written.updatedAt.getTime()).toBe(previous.getTime() + 1);
});

// ---- writeBlockedTaskWithReason (task 1667) ----
type Row = { id: number; status: string; workflowStatus: string | null; updatedAt: Date };
const reason = {
  cause: 'auto_run_item_failed',
  reason: 'did not pass the completion gate',
  actor: 'system' as const,
  source: 'test',
};

/** Fake client whose transaction stages writes and drops them when the callback throws. */
function fakeDb(
  initial: Row,
  rows: Record<string, unknown>[] = [],
  createFails = false,
  bumpAfterRead = false,
) {
  const state = { task: { ...initial }, rows: [...rows] };
  const calls = { update: 0, create: 0, transaction: 0 };
  const db = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      calls.transaction++;
      const draft = { task: { ...state.task }, rows: [...state.rows] };
      const tx = {
        task: {
          findUnique: async () => {
            const seen = { ...draft.task };
            // Simulates another writer committing between this read and the CAS update.
            if (bumpAfterRead) draft.task.updatedAt = new Date(seen.updatedAt.getTime() + 5);
            return seen;
          },
          update: async ({ where, data }: any) => {
            calls.update++;
            for (const [k, v] of Object.entries(where)) {
              const have = (draft.task as any)[k];
              const same = v instanceof Date ? have?.getTime() === v.getTime() : have === v;
              if (!same) throw new Error('Record to update not found');
            }
            draft.task = { ...draft.task, ...data };
            return { ...draft.task };
          },
        },
        workflowTransition: {
          findFirst: async () => draft.rows[draft.rows.length - 1] ?? null,
          update: async ({ where, data }: any) => {
            const i = draft.rows.findIndex((r) => r.id === where.id);
            if (i < 0) throw new Error('Record to update not found');
            draft.rows[i] = { ...draft.rows[i], ...data };
            return draft.rows[i];
          },
          create: async ({ data }: any) => {
            calls.create++;
            if (createFails) throw new Error('insert failed');
            draft.rows.push(data);
            return data;
          },
        },
      };
      const result = await fn(tx);
      state.task = draft.task;
      state.rows = draft.rows;
      return result;
    },
  };
  return { db: db as never, state, calls };
}
const row = (over: Partial<Row> = {}): Row => ({
  id: 7,
  status: 'in-progress',
  workflowStatus: 'verify_done',
  updatedAt: new Date(Date.now() + 60_000),
  ...over,
});

describe('writeBlockedTaskWithReason', () => {
  test('blocks and writes exactly one row with cause, reason and the workflow stage', async () => {
    const { db, state } = fakeDb(row());
    const result = await writeBlockedTaskWithReason(db, {
      taskId: 7,
      ...reason,
      metadata: { reason: 'caller cannot override', extra: 1 },
    });
    expect(result.transitionWritten).toBe(true);
    expect(state.task.status).toBe('blocked');
    expect(state.rows).toHaveLength(1);
    const written = state.rows[0] as any;
    expect(written).toMatchObject({
      cause: 'auto_run_item_failed',
      fromStatus: 'verify_done',
      toStatus: 'verify_done',
    });
    expect(JSON.parse(written.metadata)).toMatchObject({
      reason: 'did not pass the completion gate',
      source: 'test',
      taskStatusFrom: 'in-progress',
      taskStatusTo: 'blocked',
      extra: 1,
    });
  });

  test.each([
    ['empty cause', { cause: ' ' }],
    ['empty reason', { reason: '' }],
  ])('%s is rejected before anything is written', async (_label, over) => {
    const { db, state, calls } = fakeDb(row());
    await expect(writeBlockedTaskWithReason(db, { taskId: 7, ...reason, ...over })).rejects.toThrow(
      'without a cause and a reason',
    );
    expect(calls.transaction + calls.update + calls.create).toBe(0);
    expect(state.task.status).toBe('in-progress');
  });

  test('a failed row write rolls the hold back', async () => {
    const { db, state } = fakeDb(row(), [], true);
    await expect(writeBlockedTaskWithReason(db, { taskId: 7, ...reason })).rejects.toThrow(
      'insert failed',
    );
    expect(state.task.status).toBe('in-progress');
    expect(state.rows).toHaveLength(0);
  });

  test('a mismatched expected workflowStatus writes nothing', async () => {
    const { db, state } = fakeDb(row({ workflowStatus: 'draft', status: 'todo' }));
    await expect(
      writeBlockedTaskWithReason(db, {
        taskId: 7,
        ...reason,
        expected: { workflowStatus: 'verify_done' },
      }),
    ).rejects.toThrow();
    expect(state.task.status).toBe('todo');
    expect(state.rows).toHaveLength(0);
  });

  test('a hold that rewrites the stage records from = read stage, to = written stage', async () => {
    const { db, state } = fakeDb(row());
    await writeBlockedTaskWithReason(db, {
      taskId: 7,
      ...reason,
      data: { workflowStatus: 'plan_approved' },
    });
    expect(state.task.workflowStatus).toBe('plan_approved');
    expect(state.rows[0]).toMatchObject({ fromStatus: 'verify_done', toStatus: 'plan_approved' });
    expect(JSON.parse((state.rows[0] as any).metadata).taskStatusTo).toBe('blocked');
  });

  test('without data the transition keeps one stage: from equals to', async () => {
    const { db, state } = fakeDb(row({ workflowStatus: 'in_progress' }));
    await writeBlockedTaskWithReason(db, { taskId: 7, ...reason });
    expect(state.rows[0]).toMatchObject({ fromStatus: 'in_progress', toStatus: 'in_progress' });
  });

  test('a null workflowStatus row uses the task status as the stage', async () => {
    const { db, state } = fakeDb(row({ workflowStatus: null }));
    await writeBlockedTaskWithReason(db, {
      taskId: 7,
      ...reason,
      expected: { workflowStatus: null },
    });
    expect(state.rows[0]).toMatchObject({ fromStatus: 'in-progress', toStatus: 'in-progress' });
  });

  // Task 1667 review: a matching cause alone must never let a hold go without a findable reason.
  const at = (offsetMs: number) => new Date(row().updatedAt.getTime() + offsetMs);
  test.each([
    ['metadata null', null, 1, 'did not pass the completion gate'],
    ['reason empty', JSON.stringify({ reason: '' }), 1, 'did not pass the completion gate'],
    ['metadata not JSON', '{', 1, 'did not pass the completion gate'],
    ['reason kept, taskStatusTo missing', JSON.stringify({ reason: 'cutoff' }), 1, 'cutoff'],
  ])(
    'fresh cutoff row with %s: one row, completed with reason and taskStatusTo',
    async (_l, meta, n, why) => {
      const recorded = { id: 1, cause: 'cutoff', metadata: meta, createdAt: at(5_000) };
      const { db, state } = fakeDb(row(), [recorded]);
      const result = await writeBlockedTaskWithReason(db, {
        taskId: 7,
        ...reason,
        alreadyRecordedCause: 'cutoff',
      });
      expect(result.transitionWritten).toBe(false);
      expect(state.task.status).toBe('blocked');
      expect(state.rows).toHaveLength(n);
      const metadata = JSON.parse((state.rows[0] as any).metadata);
      expect(metadata).toMatchObject({ reason: why, taskStatusTo: 'blocked', blockSource: 'test' });
    },
  );

  test.each([
    ['written before the task revision (a past, resumed block)', -1, 2],
    ['written at exactly the task revision', 0, 1],
  ])('a matching row %s', async (_l, offset, n) => {
    const meta = JSON.stringify({ reason: 'old stop', taskStatusTo: 'blocked' });
    const { db, state } = fakeDb(row(), [
      { id: 1, cause: 'cutoff', metadata: meta, createdAt: at(offset) },
    ]);
    await writeBlockedTaskWithReason(db, { taskId: 7, ...reason, alreadyRecordedCause: 'cutoff' });
    expect(state.rows).toHaveLength(n);
    const last = JSON.parse((state.rows[n - 1] as any).metadata);
    expect(last.reason).toBe(n === 2 ? 'did not pass the completion gate' : 'old stop');
    if (n === 2) expect(last.expectedRecordedCause).toBe('cutoff');
  });

  test('alreadyRecordedCause not on the latest row still writes the reason row', async () => {
    const { db, state } = fakeDb(row(), [{ cause: 'cutoff' }, { cause: 'other' }]);
    await writeBlockedTaskWithReason(db, { taskId: 7, ...reason, alreadyRecordedCause: 'cutoff' });
    expect(state.rows).toHaveLength(3);
    expect(JSON.parse((state.rows[2] as any).metadata).expectedRecordedCause).toBe('cutoff');
  });

  test('an already blocked task gets a row on every call', async () => {
    const { db, state } = fakeDb(row({ status: 'blocked' }));
    await writeBlockedTaskWithReason(db, { taskId: 7, ...reason });
    await writeBlockedTaskWithReason(db, { taskId: 7, ...reason });
    expect(state.rows).toHaveLength(2);
  });

  test('a writer that commits between the read and the update wins: no hold, no row', async () => {
    const { db, state } = fakeDb(row(), [], false, true);
    await expect(writeBlockedTaskWithReason(db, { taskId: 7, ...reason })).rejects.toThrow(
      'Record to update not found',
    );
    expect(state.task.status).toBe('in-progress');
    expect(state.rows).toHaveLength(0);
  });
});
