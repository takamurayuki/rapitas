/**
 * workflow-plan-question-guard.blocked-row.test
 *
 * The question-budget hold leaves exactly one reason row on each axis, and never overwrites a
 * task that was completed, stopped or resumed while the block record was being collected
 * (task 1669).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  liveFakeDb,
  metadataOf,
  type FakeRow,
} from '../../tests/helpers/blocked-write-fake-db';

let fake = createBlockedWriteFakeDb();
const prisma = liveFakeDb(() => fake.db);
mock.module('../../config', () => ({ prisma }));
mock.module('../../config/database', () => ({ prisma }));
const createNotification = mock(async (_n: { title: string }) => ({}));
mock.module('../communication/notification-service', () => ({ createNotification }));

const { blockPlanQuestionOverBudget } = await import('./workflow-plan-question-guard');

/** A record loader that lets another operation touch the task while it "collects". */
const loadRecord =
  (during: () => void = () => {}) =>
  async () =>
    ({
      collectPlanQuestionBlockRecord: async () => {
        during();
        return { pendingQuestion: 'Q' };
      },
    }) as unknown as typeof import('./plan-question-block-record');

const block = (during?: () => void) =>
  blockPlanQuestionOverBudget(1, 3, 3, 'agent', 'Q', loadRecord(during));
const move = (fields: FakeRow) => () => Object.assign(fake.state.tasks[0], fields);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  createNotification.mockClear();
  fake = createBlockedWriteFakeDb({ tasks: [{ id: 1, workflowStatus: 'plan_approved' }] });
});

describe('blockPlanQuestionOverBudget hold', () => {
  test.each([
    ['agent', 'plan_question_budget_exhausted'],
    ['operator', 'operator_action_wait_exhausted'],
  ] as const)('%s axis writes one %s row', async (axis, cause) => {
    await blockPlanQuestionOverBudget(1, 3, 3, axis, 'Q', loadRecord());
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

  test.each([
    ['completed', { status: 'done', workflowStatus: 'completed', updatedAt: new Date() }],
    ['stopped', { status: 'todo', workflowStatus: 'draft', updatedAt: new Date() }],
    ['stopped and resumed (same stage, new revision)', { updatedAt: new Date() }],
  ])('a task %s during collection is not overwritten', async (_label, fields) => {
    await block(move(fields));
    await flush();
    expect(fake.state.tasks[0]).toMatchObject(fields);
    expect(fake.state.tasks[0].status).not.toBe('blocked');
    expect(fake.holdRows()).toHaveLength(0);
    // The decision stays on record, and nobody is told the task is blocked.
    expect(fake.rowsWithCause('plan_question_budget_exhausted')).toHaveLength(1);
    expect(createNotification.mock.calls.map((c) => c[0].title)).not.toContain(
      'plan質問の上限到達（ブロック）',
    );
  });

  test('an unreadable task is left alone, with the reason kept on record', async () => {
    const read = fake.db.task.findUnique;
    let reads = 0;
    fake.db.task.findUnique = async (args) => {
      if (reads++ === 0) throw new Error('read unavailable');
      return read(args);
    };
    await block();
    expect(fake.state.tasks[0].status).toBe('in-progress');
    expect(fake.holdRows()).toHaveLength(0);
    expect(fake.rowsWithCause('plan_question_budget_exhausted')).toHaveLength(1);
  });

  test('one failed write is retried and still leaves one hold row', async () => {
    fake.fail.taskUpdate = 1;
    await block();
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.holdRows()).toHaveLength(1);
  });
});
