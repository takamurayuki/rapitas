/**
 * workflow-orchestrator-plan-guard.blocked-row.test
 *
 * The exhausted plan-replan hold leaves exactly one reason row (task 1669).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  liveFakeDb,
  metadataOf,
} from '../../tests/helpers/blocked-write-fake-db';

let fake = createBlockedWriteFakeDb();
const prisma = liveFakeDb(() => fake.db);
mock.module('../../config', () => ({ prisma }));
mock.module('../../config/database', () => ({ prisma }));
mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: async () => null,
  archiveWorkflowFile: async () => false,
}));
mock.module('./phase-output-validator', () => ({ isReusableArtifact: () => false }));
mock.module('./workflow-redispatch', () => ({ scheduleWorkflowRedispatch: () => {} }));
mock.module('../communication/notification-service', () => ({
  createNotification: async () => ({}),
}));

const { guardPlanValidity } = await import('./workflow-orchestrator-plan-guard');

const run = () =>
  guardPlanValidity(
    1,
    { role: 'implementer', outputFile: null, nextStatus: 'in_progress' },
    'standard',
    'ja',
  );

beforeEach(() => {
  fake = createBlockedWriteFakeDb({
    tasks: [{ id: 1, workflowStatus: 'plan_approved' }],
    rows: [1, 2, 3].map(() => ({ taskId: 1, cause: 'plan_invalid_replan' })),
  });
});

describe('guardPlanValidity exhausted hold', () => {
  test('writes one row with cause, reason and taskStatusTo', async () => {
    expect((await run()).done).toBe(true);
    const rows = fake.rowsWithCause('plan_invalid_replan_exhausted');
    expect(rows).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(1);
    expect(rows[0].toStatus).toBe('plan_approved');
    expect(metadataOf(rows[0])).toMatchObject({ priorReplans: 3, taskStatusTo: 'blocked' });
    expect(metadataOf(rows[0]).reason).toBeTruthy();
  });

  test('a hold that fails twice keeps one row that does not read as a hold', async () => {
    fake.fail.taskUpdate = 2;
    await run();
    expect(fake.rowsWithCause('plan_invalid_replan_exhausted')).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(0);
  });
});
