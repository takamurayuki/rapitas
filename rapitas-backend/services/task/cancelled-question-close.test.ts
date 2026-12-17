import { describe, expect, test } from 'bun:test';
import type { Prisma } from '../../generated/prisma-postgres';
import { closeQuestionForCancelledTask } from './cancelled-question-close';
import { fakeQuestionDb } from './cancelled-question-fake-db.test-support';

const asTx = (db: unknown) => db as Prisma.TransactionClient;

describe('closeQuestionForCancelledTask', () => {
  test('closes the unanswered question when a question-waiting task is cancelled', async () => {
    const tasks = [{ id: 1, status: 'cancelled', workflowStatus: 'awaiting_question' }];
    const { db, files, versions } = fakeQuestionDb(tasks, [1]);
    expect(await closeQuestionForCancelledTask(asTx(db), 1)).toBe(true);
    expect(tasks[0].workflowStatus).toBeNull();
    expect(files.has('1:question')).toBe(false);
    expect(versions).toHaveLength(1);
  });

  test('leaves a cancelled task that is not waiting for a question untouched', async () => {
    const tasks = [{ id: 2, status: 'cancelled', workflowStatus: 'research_done' }];
    const { db, versions } = fakeQuestionDb(tasks, [2]);
    expect(await closeQuestionForCancelledTask(asTx(db), 2)).toBe(false);
    expect(tasks[0].workflowStatus).toBe('research_done');
    expect(versions).toHaveLength(0);
  });

  test('does not touch a question-waiting task that is not cancelled', async () => {
    const tasks = [{ id: 3, status: 'in-progress', workflowStatus: 'awaiting_question' }];
    const { db, files } = fakeQuestionDb(tasks, [3]);
    expect(await closeQuestionForCancelledTask(asTx(db), 3)).toBe(false);
    expect(tasks[0].workflowStatus).toBe('awaiting_question');
    expect(files.has('3:question')).toBe(true);
  });

  test('closes the status alone when the row has no question file', async () => {
    const tasks = [{ id: 4, status: 'cancelled', workflowStatus: 'awaiting_question' }];
    const { db, versions } = fakeQuestionDb(tasks);
    expect(await closeQuestionForCancelledTask(asTx(db), 4)).toBe(true);
    expect(tasks[0].workflowStatus).toBeNull();
    expect(versions).toHaveLength(0);
  });
});
