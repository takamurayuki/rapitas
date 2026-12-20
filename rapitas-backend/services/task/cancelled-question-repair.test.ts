import { describe, expect, test } from 'bun:test';
import { repairCancelledQuestions, type RepairClient } from './cancelled-question-repair';
import { fakeQuestionDb } from './cancelled-question-fake-db.test-support';

const asClient = (db: unknown) => db as RepairClient;

describe('repairCancelledQuestions', () => {
  test('repairs a cancelled row that still shows awaiting_question', async () => {
    const tasks = [
      { id: 1, status: 'cancelled', workflowStatus: 'awaiting_question' },
      { id: 2, status: 'todo', workflowStatus: 'awaiting_question' },
    ];
    const { db, files } = fakeQuestionDb(tasks, [1, 2]);
    expect(await repairCancelledQuestions(asClient(db))).toBe(1);
    expect(tasks[0].workflowStatus).toBeNull();
    expect(files.has('1:question')).toBe(false);
    // 取り消していない質問待ちは触らない
    expect(tasks[1].workflowStatus).toBe('awaiting_question');
    expect(files.has('2:question')).toBe(true);
  });

  test('repair is idempotent across two runs', async () => {
    const tasks = [{ id: 1, status: 'cancelled', workflowStatus: 'awaiting_question' }];
    const { db, versions } = fakeQuestionDb(tasks, [1]);
    expect(await repairCancelledQuestions(asClient(db))).toBe(1);
    const after = JSON.stringify([tasks, versions]);
    expect(await repairCancelledQuestions(asClient(db))).toBe(0);
    expect(JSON.stringify([tasks, versions])).toBe(after);
  });

  test('repairs a row that has no question file', async () => {
    const tasks = [{ id: 5, status: 'cancelled', workflowStatus: 'awaiting_question' }];
    const { db } = fakeQuestionDb(tasks);
    expect(await repairCancelledQuestions(asClient(db))).toBe(1);
    expect(tasks[0].workflowStatus).toBeNull();
  });

  test('returns zero when no row needs repair', async () => {
    const { db } = fakeQuestionDb([{ id: 1, status: 'done', workflowStatus: null }]);
    expect(await repairCancelledQuestions(asClient(db))).toBe(0);
  });

  test('one failing row does not stop the rest', async () => {
    const tasks = [
      { id: 1, status: 'cancelled', workflowStatus: 'awaiting_question' },
      { id: 2, status: 'cancelled', workflowStatus: 'awaiting_question' },
    ];
    const { db } = fakeQuestionDb(tasks, [1, 2]);
    let calls = 0;
    const flaky = {
      ...db,
      $transaction: async (run: (tx: unknown) => Promise<unknown>) => {
        if (++calls === 1) throw new Error('locked');
        return db.$transaction(run);
      },
    };
    expect(await repairCancelledQuestions(asClient(flaky))).toBe(1);
    expect(tasks[1].workflowStatus).toBeNull();
  });

  test('repair failure is swallowed with a warning', async () => {
    const broken = {
      task: {
        findMany: async () => {
          throw new Error('db down');
        },
      },
    };
    expect(await repairCancelledQuestions(asClient(broken))).toBe(0);
  });
});
