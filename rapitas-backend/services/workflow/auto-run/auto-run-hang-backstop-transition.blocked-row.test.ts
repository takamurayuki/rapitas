/**
 * auto-run-hang-backstop-transition.blocked-row.test
 *
 * The hang backstop's hold leaves exactly one reason row, and a hold that cannot be written
 * keeps the reason on record without reading as a hold (task 1669).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createBlockedWriteFakeDb, metadataOf } from '../../../tests/helpers/blocked-write-fake-db';

let fake = createBlockedWriteFakeDb();
mock.module('../../../config/database', () => ({
  prisma: {
    get task() {
      return fake.db.task;
    },
    get workflowTransition() {
      return fake.db.workflowTransition;
    },
  },
}));

const { recordHangBackstopBlock, HANG_BACKSTOP_CAUSE } =
  await import('./auto-run-hang-backstop-transition');

const STATE = { status: 'in-progress', workflowStatus: 'plan_approved' };
const block = () => recordHangBackstopBlock(fake.db as never, 1, STATE, 45, false);

beforeEach(() => {
  fake = createBlockedWriteFakeDb({ tasks: [{ id: 1, workflowStatus: 'plan_approved' }] });
});

describe('recordHangBackstopBlock', () => {
  test('blocks the task with one row carrying cause, reason and taskStatusTo', async () => {
    await block();
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0]).toMatchObject({
      cause: HANG_BACKSTOP_CAUSE,
      fromStatus: 'plan_approved',
      toStatus: 'blocked',
    });
    expect(metadataOf(fake.state.rows[0])).toMatchObject({
      taskStatusTo: 'blocked',
      wallMinutes: 45,
    });
    expect(metadataOf(fake.state.rows[0]).reason).toContain('45');
  });

  test('a failed hold never throws and leaves a row that does not read as a hold', async () => {
    fake.fail.taskUpdate = 1;
    await block();
    expect(fake.state.tasks[0].status).toBe('in-progress');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(0);
    expect(metadataOf(fake.state.rows[0]).blockWriteFailed).toBe(true);
  });
});
