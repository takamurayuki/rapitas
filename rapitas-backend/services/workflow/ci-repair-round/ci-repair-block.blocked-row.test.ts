/**
 * ci-repair-block.blocked-row.test
 *
 * A CI-repair round stopped with the production record/block collaborators leaves exactly one
 * reason row: the hold completes the row recorded just before (task 1669).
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
// Git, agent and verification collaborators are not on the block path.
mock.module('./presave-checks', () => ({}));
mock.module('../../agents/agent-orchestrator', () => ({ AgentOrchestrator: {} }));
mock.module('./no-diff-recovery/recovery', () => ({}));

const { blockCiRepairRound } = await import('./ci-repair-block');

const stop = () => blockCiRepairRound(1, { outcome: 'presave_failed', reason: 'lint' } as never);

describe('blockCiRepairRound with the production block', () => {
  test('leaves one row with cause, reason and taskStatusTo', async () => {
    fake = createBlockedWriteFakeDb({ tasks: [{ id: 1 }] });
    await stop();
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0].cause).toBe('ci_repair_publish_failed');
    expect(metadataOf(fake.state.rows[0])).toMatchObject({
      reason: 'lint',
      taskStatusTo: 'blocked',
    });
  });

  test('a hold that fails once is retried and still leaves one row', async () => {
    fake = createBlockedWriteFakeDb({ tasks: [{ id: 1 }] });
    fake.fail.taskUpdate = 1;
    await stop();
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(1);
    expect(fake.state.rows[0].cause).toBe('ci_repair_publish_failed');
    expect(metadataOf(fake.state.rows[0]).reason).toBeTruthy();
  });

  test('two failed holds add no second row', async () => {
    fake = createBlockedWriteFakeDb({ tasks: [{ id: 1 }] });
    fake.fail.taskUpdate = 2;
    await stop();
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(0);
  });
});
