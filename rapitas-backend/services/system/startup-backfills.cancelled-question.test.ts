/**
 * startup-backfills.cancelled-question.test
 *
 * The boot path of rapitas-backend/index.ts (server-main warm-up → runStartupBackfills)
 * repairs cancelled tasks left on awaiting_question (task 1928).
 */
import { describe, expect, mock, test } from 'bun:test';
import { fakeQuestionDb } from '../task/cancelled-question-fake-db.test-support';

let tasks: { id: number; status: string; workflowStatus: string | null }[] = [];
let files = new Map<string, unknown>();
const dbRef: { current: unknown } = { current: null };
/** A fresh fixture per case, so a case never depends on the one before it. */
function resetFixture() {
  tasks = [
    { id: 1, status: 'cancelled', workflowStatus: 'awaiting_question' },
    { id: 2, status: 'todo', workflowStatus: 'awaiting_question' },
  ];
  const fake = fakeQuestionDb(tasks, [1, 2]);
  files = fake.files;
  dbRef.current = fake.db;
}
resetFixture();
const dbProxy = new Proxy(
  {},
  { get: (_t, key) => (dbRef.current as Record<string, unknown>)[key as string] },
);
const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../config/database', () => ({ prisma: dbProxy }));
mock.module('../workflow/workflow-db-backfill', () => ({
  backfillWorkflowFilesToDatabase: async () => 0,
}));
mock.module('./rapi-profile-backfill', () => ({ backfillRapiProfileToDatabase: async () => 0 }));
mock.module('./label-category-backfill', () => ({ backfillLabelCategories: async () => 0 }));
mock.module('../agents/session-cost-recovery', () => ({
  recoverSessionTotalsOnBoot: async () => 0,
}));

const { runStartupBackfills } = await import('./startup-backfills');

describe('startup backfills (index.ts boot path)', () => {
  test('repairs a cancelled row that still shows awaiting_question', async () => {
    resetFixture();
    const result = await runStartupBackfills();
    expect(result.cancelledQuestions).toBe(1);
    expect(tasks[0].workflowStatus).toBeNull();
    expect(files.has('1:question')).toBe(false);
    expect(tasks[1].workflowStatus).toBe('awaiting_question');
  });

  test('repair is idempotent across two runs', async () => {
    resetFixture();
    expect((await runStartupBackfills()).cancelledQuestions).toBe(1);
    const before = JSON.stringify(tasks);
    expect((await runStartupBackfills()).cancelledQuestions).toBe(0);
    expect(JSON.stringify(tasks)).toBe(before);
  });
});
