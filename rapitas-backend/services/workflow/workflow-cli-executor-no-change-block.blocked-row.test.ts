/**
 * workflow-cli-executor-no-change-block.blocked-row.test
 *
 * The change-less verify hold leaves exactly one reason row, and a failed write leaves neither
 * hold nor row (task 1669).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  liveFakeDb,
  metadataOf,
} from '../../tests/helpers/blocked-write-fake-db';

let fake = createBlockedWriteFakeDb();
mock.module('../../config', () => ({ prisma: liveFakeDb(() => fake.db) }));

const { blockVerifyWithoutChanges } = await import('./workflow-cli-executor-no-change-block');

const run = () =>
  blockVerifyWithoutChanges({
    taskId: 1,
    currentWfStatus: 'in_progress',
    actor: 'verifier',
    sessionId: 4,
    reason: 'no_diff',
  });

beforeEach(() => {
  fake = createBlockedWriteFakeDb({ tasks: [{ id: 1 }] });
});

describe('blockVerifyWithoutChanges', () => {
  test('writes one row with cause, reason and taskStatusTo', async () => {
    expect(await run()).toBe('in_progress');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0]).toMatchObject({ cause: 'verify_no_changes', sessionId: 4 });
    expect(metadataOf(fake.state.rows[0])).toMatchObject({
      reason: 'no_diff',
      taskStatusTo: 'blocked',
    });
  });

  test('a failed write propagates and leaves nothing behind', async () => {
    fake.fail.transitionCreate = 1;
    await expect(run()).rejects.toThrow('injected');
    expect(fake.state.tasks[0].status).toBe('in-progress');
    expect(fake.state.rows).toHaveLength(0);
  });
});
