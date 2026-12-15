/**
 * subtask-completion-handler.blocked-row.test
 *
 * A parent held for a failed subtask leaves exactly one reason row; a hold that cannot be
 * written is not announced as blocked (task 1669).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  liveFakeDb,
  metadataOf,
} from '../../tests/helpers/blocked-write-fake-db';

let fake = createBlockedWriteFakeDb();
const live = liveFakeDb(() => fake.db);
const siblings = [{ id: 901, title: 'sub', status: 'failed', workflowStatus: 'verify_done' }];
mock.module('../../config/database', () => ({
  prisma: {
    get task() {
      return { ...live.task, findMany: async () => siblings };
    },
    get workflowTransition() {
      return live.workflowTransition;
    },
    $transaction: live.$transaction,
  },
}));
const broadcast = mock((_channel: string, _event: string, _payload: unknown) => {});
mock.module('../communication/realtime-service', () => ({
  realtimeService: { sendTaskUpdate: () => {}, broadcast },
  RealtimeService: class {},
}));
mock.module('./workflow-file-utils', () => ({ writeWorkflowFile: async () => {} }));
mock.module('../task/task-resolver', () => ({
  resolveTaskSubtaskInfo: async () => ({ parentId: 900 }),
  resolveTaskWithThemeAndCategory: async () => ({
    id: 900,
    title: 'parent',
    status: 'in-progress',
    workflowStatus: 'in_progress',
  }),
}));

const { onSubtaskCompleted } = await import('./subtask-completion-handler');

beforeEach(() => {
  broadcast.mockClear();
  fake = createBlockedWriteFakeDb({ tasks: [{ id: 900 }] });
});

describe('failed-subtask parent hold', () => {
  test('writes one row with cause, reason and taskStatusTo', async () => {
    await onSubtaskCompleted(901);
    expect(fake.state.tasks[0]).toMatchObject({ status: 'blocked', workflowStatus: 'verify_done' });
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0]).toMatchObject({ cause: 'subtask_failed', toStatus: 'verify_done' });
    expect(metadataOf(fake.state.rows[0])).toMatchObject({
      taskStatusTo: 'blocked',
      failedCount: 1,
    });
    expect(metadataOf(fake.state.rows[0]).reason).toBeTruthy();
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  test('a hold that cannot be written announces nothing and does not read as a hold', async () => {
    fake.fail.taskUpdate = 1;
    await onSubtaskCompleted(901);
    expect(fake.holdRows()).toHaveLength(0);
    expect(fake.rowsWithCause('subtask_failed')).toHaveLength(1);
    expect(broadcast).not.toHaveBeenCalled();
  });
});
