/**
 * blocked-task-write.row-options.test
 *
 * The options added for task 1670: the revision the caller read (`expected.updatedAt`), an
 * explicit row stage (`rowStatus`), and the carry-over of a pending question's resume data.
 */
import { describe, expect, test } from 'bun:test';
import { writeBlockedTaskWithReason } from './blocked-task-write';

type Row = Record<string, unknown>;

const REVISION = new Date(Date.now() + 60_000);

/** Fake client whose transaction drops staged changes when the callback throws. */
function fakeDb(workflowStatus: string | null, rows: Row[] = [], questionReadFails = false) {
  const state = {
    task: { id: 7, status: 'in-progress', workflowStatus, updatedAt: REVISION } as Row,
    rows: [...rows],
  };
  const db = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const draft = { task: { ...state.task }, rows: [...state.rows] };
      const tx = {
        task: {
          findUnique: async () => ({ ...draft.task }),
          update: async ({ where, data }: { where: Row; data: Row }) => {
            const seen = draft.task.updatedAt as Date;
            if ((where.updatedAt as Date).getTime() !== seen.getTime()) {
              throw new Error('Record to update not found');
            }
            draft.task = { ...draft.task, ...data };
            return { ...draft.task };
          },
        },
        workflowTransition: {
          findFirst: async ({ where }: { where: Row }) => {
            if (questionReadFails) throw new Error('read unavailable');
            const hits = draft.rows.filter((r) => r.toStatus === where.toStatus);
            return hits[hits.length - 1] ?? null;
          },
          create: async ({ data }: { data: Row }) => {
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
  return { db: db as never, state };
}

const input = {
  taskId: 7,
  cause: 'manual_block_task_update',
  reason: 'stopped by hand',
  actor: 'user' as const,
  source: 'test',
};

const metadataOf = (row: Row) => JSON.parse(row.metadata as string) as Row;

describe('expected.updatedAt', () => {
  test('writes when the task still holds the revision the caller read', async () => {
    const { db, state } = fakeDb('in_progress');
    await writeBlockedTaskWithReason(db, { ...input, expected: { updatedAt: REVISION } });
    expect(state.task.status).toBe('blocked');
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ cause: 'manual_block_task_update' });
    expect(metadataOf(state.rows[0])).toMatchObject({
      reason: 'stopped by hand',
      taskStatusTo: 'blocked',
    });
  });

  test('a revision one millisecond older writes neither the hold nor a row', async () => {
    const { db, state } = fakeDb('in_progress');
    const stale = new Date(REVISION.getTime() - 1);
    await expect(
      writeBlockedTaskWithReason(db, { ...input, expected: { updatedAt: stale } }),
    ).rejects.toThrow('Record to update not found');
    expect(state.task.status).toBe('in-progress');
    expect(state.rows).toHaveLength(0);
  });
});

describe('rowStatus', () => {
  test('replaces the row stages while metadata still marks the hold', async () => {
    const { db, state } = fakeDb('verify_done');
    await writeBlockedTaskWithReason(db, {
      ...input,
      rowStatus: { fromStatus: null, toStatus: 'blocked' },
    });
    expect(state.rows[0]).toMatchObject({ fromStatus: null, toStatus: 'blocked' });
    expect(metadataOf(state.rows[0]).taskStatusTo).toBe('blocked');
  });
});

describe('pending question carry-over', () => {
  const question = {
    toStatus: 'awaiting_question',
    fromStatus: 'plan_approved',
    cause: 'agent_question',
    metadata: JSON.stringify({ previousStatus: 'plan_approved', kind: 'spec_change', other: 1 }),
  };

  test('keeps the resume stage, previousStatus and kind on the newer question-stage row', async () => {
    const { db, state } = fakeDb('awaiting_question', [question]);
    await writeBlockedTaskWithReason(db, input);
    const written = state.rows[1];
    expect(written).toMatchObject({
      fromStatus: 'plan_approved',
      toStatus: 'awaiting_question',
      cause: 'manual_block_task_update',
    });
    const metadata = metadataOf(written);
    expect(metadata).toMatchObject({
      previousStatus: 'plan_approved',
      kind: 'spec_change',
      reason: 'stopped by hand',
      taskStatusTo: 'blocked',
    });
    expect(metadata.other).toBeUndefined();
  });

  test.each([
    ['metadata is null', null],
    ['metadata is not JSON', '{'],
  ])('copies no resume fields when the question %s', async (_label, metadata) => {
    const { db, state } = fakeDb('awaiting_question', [{ ...question, metadata }]);
    await writeBlockedTaskWithReason(db, input);
    expect(state.rows[1]).toMatchObject({ fromStatus: 'plan_approved' });
    expect(metadataOf(state.rows[1])).not.toHaveProperty('previousStatus');
    expect(metadataOf(state.rows[1])).not.toHaveProperty('kind');
  });

  test('without a question row on record the stage is used as is', async () => {
    const { db, state } = fakeDb('awaiting_question');
    await writeBlockedTaskWithReason(db, input);
    expect(state.rows[0]).toMatchObject({
      fromStatus: 'awaiting_question',
      toStatus: 'awaiting_question',
    });
  });

  test('a failed question read rolls the hold back', async () => {
    const { db, state } = fakeDb('awaiting_question', [question], true);
    await expect(writeBlockedTaskWithReason(db, input)).rejects.toThrow('read unavailable');
    expect(state.task.status).toBe('in-progress');
    expect(state.rows).toHaveLength(1);
  });
});
