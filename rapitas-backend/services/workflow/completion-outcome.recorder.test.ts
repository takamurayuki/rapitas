/**
 * completion-outcome.recorder.test
 *
 * Task 2095: the de-duplication matches the row the REAL `recordTaskOutcome`
 * writes (the other suites stub the recorder and write the row themselves).
 * Real SQLite; only the steps that call a model are stubbed.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from './jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

mock.module('./process-retro/retro-review', () => ({ runProcessRetro: async () => {} }));
mock.module('../memory/playbook/playbook-generate', () => ({
  maybeGeneratePlaybook: async () => {},
}));
mock.module('../self-learning/task-learning-recorder', () => ({
  recordTaskLearningArtifacts: async () => {},
}));

const { recordCompletionOutcome } = await import('./completion-outcome');

afterAll(dispose);

describe('recordCompletionOutcome with the real recorder', () => {
  test('a second call finds the recorded row and adds none', async () => {
    const task = await db.task.create({
      data: { title: 't', status: 'done', workflowStatus: 'completed' },
    });
    const count = () =>
      db.timelineEvent.count({
        where: { eventType: 'task_outcome', correlationId: `task_${task.id}` },
      });
    await recordCompletionOutcome(task.id, db);
    expect(await count()).toBe(1);
    await recordCompletionOutcome(task.id, db);
    expect(await count()).toBe(1);
  });
});
