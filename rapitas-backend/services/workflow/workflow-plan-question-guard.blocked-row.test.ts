/**
 * workflow-plan-question-guard.blocked-row.test
 *
 * The question-budget hold leaves exactly one reason row on each axis (task 1669).
 */
import { describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  liveFakeDb,
  metadataOf,
} from '../../tests/helpers/blocked-write-fake-db';

let fake = createBlockedWriteFakeDb();
const prisma = liveFakeDb(() => fake.db);
mock.module('../../config', () => ({ prisma }));
mock.module('../../config/database', () => ({ prisma }));
mock.module('../communication/notification-service', () => ({
  createNotification: async () => ({}),
}));

const { blockPlanQuestionOverBudget } = await import('./workflow-plan-question-guard');

const loadRecord = async () =>
  ({
    collectPlanQuestionBlockRecord: async () => ({ pendingQuestion: 'Q' }),
  }) as unknown as typeof import('./plan-question-block-record');

describe('blockPlanQuestionOverBudget hold', () => {
  test.each([
    ['agent', 'plan_question_budget_exhausted'],
    ['operator', 'operator_action_wait_exhausted'],
  ] as const)('%s axis writes one %s row', async (axis, cause) => {
    fake = createBlockedWriteFakeDb({ tasks: [{ id: 1, workflowStatus: 'plan_approved' }] });
    await blockPlanQuestionOverBudget(1, 3, 3, axis, 'Q', loadRecord);
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0]).toMatchObject({ cause, toStatus: 'plan_approved' });
    expect(metadataOf(fake.state.rows[0])).toMatchObject({
      taskStatusTo: 'blocked',
      pendingQuestion: 'Q',
      axis,
    });
    expect(metadataOf(fake.state.rows[0]).reason).toBeTruthy();
  });
});
