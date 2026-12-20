import { describe, expect, mock, test } from 'bun:test';
import type { PrismaClient } from '../../generated/prisma-postgres';
import { fakeQuestionDb } from './cancelled-question-fake-db.test-support';

mock.module('../workflow/auto-run/theme-auto-run-service', () => ({}));
mock.module('../notes/deliverables/deliverable-completion', () => ({
  completionRecordBatchOps: () => [],
  onTaskCompleted: () => {},
}));
const { writeTaskStatusUpdate } = await import('./task-status-write');

const completion = { completing: false, completionAt: new Date(0), workspaceId: null };
const cancelArgs = { where: { id: 1 }, data: { status: 'cancelled' } };
const asDb = (db: unknown) => db as PrismaClient;

function setup() {
  const tasks = [{ id: 1, status: 'in-progress', workflowStatus: 'awaiting_question' }];
  return { tasks, ...fakeQuestionDb(tasks, [1]) };
}

describe('writeTaskStatusUpdate and a question-waiting task', () => {
  test('closes the unanswered question when a question-waiting task is cancelled', async () => {
    const { tasks, db, files } = setup();
    await writeTaskStatusUpdate(asDb(db), 1, cancelArgs, 'cancelled', completion);
    expect(tasks[0].status).toBe('cancelled');
    expect(tasks[0].workflowStatus).toBeNull();
    expect(files.has('1:question')).toBe(false);
  });

  test('closes the question on the batch transaction branch', async () => {
    const { tasks, db, files } = setup();
    // 代役クライアント: themeAutoRun.findMany が無いのでバッチ分岐に入る
    const batch = { ...db, themeAutoRun: { updateMany: async () => ({ count: 0 }) } };
    await writeTaskStatusUpdate(asDb(batch), 1, cancelArgs, 'cancelled', completion);
    expect(tasks[0].workflowStatus).toBeNull();
    expect(files.has('1:question')).toBe(false);
  });

  test('does not close questions when a task is completed', async () => {
    const { tasks, db, files } = setup();
    await writeTaskStatusUpdate(
      asDb(db),
      1,
      { where: { id: 1 }, data: { status: 'done' } },
      'done',
      completion,
    );
    expect(tasks[0].workflowStatus).toBe('awaiting_question');
    expect(files.has('1:question')).toBe(true);
  });
});
