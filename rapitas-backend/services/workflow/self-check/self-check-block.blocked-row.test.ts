/**
 * self-check-block.blocked-row.test
 *
 * The fail-closed handoff, run with its production collaborators, leaves exactly one reason row:
 * the hold completes the row recorded just before (task 1669).
 */
import { describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  liveFakeDb,
  metadataOf,
} from '../../../tests/helpers/blocked-write-fake-db';

let fake = createBlockedWriteFakeDb();
const live = liveFakeDb(() => fake.db);
const prisma = {
  get task() {
    return live.task;
  },
  get workflowTransition() {
    return live.workflowTransition;
  },
  $transaction: live.$transaction,
  workflowQueueItem: { updateMany: async () => ({ count: 1 }) },
};
mock.module('../../../config', () => ({ prisma }));
mock.module('../../../config/database', () => ({ prisma }));

const { failClosedHandoff, SELF_CHECK_UNAVAILABLE_CAUSE } = await import('./self-check-block');

describe('failClosedHandoff with the production block', () => {
  test('leaves one row with cause, reason and taskStatusTo', async () => {
    fake = createBlockedWriteFakeDb({ tasks: [{ id: 1 }] });
    await failClosedHandoff(1, 'hold', new Error('x'));
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0].cause).toBe(SELF_CHECK_UNAVAILABLE_CAUSE);
    expect(metadataOf(fake.state.rows[0])).toMatchObject({ taskStatusTo: 'blocked' });
    expect(metadataOf(fake.state.rows[0]).reason).toBeTruthy();
  });

  test('a hold that fails once is retried and still leaves one row', async () => {
    fake = createBlockedWriteFakeDb({ tasks: [{ id: 1 }] });
    fake.fail.taskUpdate = 1;
    await failClosedHandoff(1, 'hold', new Error('x'));
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(1);
    expect(fake.state.rows[0].cause).toBe(SELF_CHECK_UNAVAILABLE_CAUSE);
    expect(metadataOf(fake.state.rows[0]).reason).toBeTruthy();
  });

  test('two failed holds add no second row', async () => {
    fake = createBlockedWriteFakeDb({ tasks: [{ id: 1 }] });
    fake.fail.taskUpdate = 2;
    await failClosedHandoff(1, 'hold', new Error('x'));
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(0);
  });
});
