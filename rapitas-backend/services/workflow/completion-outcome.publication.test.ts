/**
 * completion-outcome.publication.test
 *
 * Task 2095: the override / resume publication completes a task without going
 * through `onTaskCompleted`, so it must record the outcome itself — once.
 * Real SQLite; `recordTaskOutcome` is stubbed and writes the `task_outcome` row.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from './jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

const calls: Array<[number, string]> = [];
mock.module('./outcome-telemetry', () => ({
  findOutcomeModel: async () => null,
  readWorkflowArtifacts: async () => [],
  recentThemeEscalation: async () => 0,
  recordTaskOutcome: async (taskId: number, finalStatus: string) => {
    calls.push([taskId, finalStatus]);
    await db.timelineEvent.create({
      data: {
        eventType: 'task_outcome',
        payload: JSON.stringify({ taskId, finalStatus }),
        correlationId: `task_${taskId}`,
      },
    });
  },
}));
mock.module('./verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));

const { settlePublication } = await import('./publish/publication-settle');

afterAll(dispose);
beforeEach(() => {
  calls.length = 0;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function settledCalls(): Promise<Array<[number, string]>> {
  for (let i = 0; i < 100 && calls.length === 0; i += 1) await sleep(10);
  await sleep(150);
  return calls;
}

async function seedTask(): Promise<number> {
  const task = await db.task.create({
    data: { title: 't', status: 'in-progress', workflowStatus: 'verify_done' },
  });
  return task.id;
}

const settle = (taskId: number, noChange: boolean) =>
  settlePublication({
    taskId,
    verifyContent: '# verify',
    source: 'test',
    metadata: {},
    acpr: (noChange
      ? {
          requested: { autoCommit: true, autoCreatePR: true },
          autoCommitResult: { success: true, filesChanged: 0 },
          autoPRResult: { success: false, error: 'No commits between develop and branch' },
        }
      : { requested: { autoCommit: false, autoCreatePR: false } }) as never,
    publisher: {
      isNoChangeCompletion: () => noChange,
      handleVerifyGateBlocked: async () => ({}) as never,
    },
  });

describe('settlePublication records the outcome once', () => {
  test('publication settle without changes records once', async () => {
    const id = await seedTask();
    expect(await settle(id, true)).toBe('completed');
    expect(await settledCalls()).toEqual([[id, 'completed']]);
  });

  test('override publish verify_passed records once', async () => {
    const id = await seedTask();
    expect(await settle(id, false)).toBe('completed');
    expect(await settledCalls()).toEqual([[id, 'completed']]);
    expect(await settle(id, false)).toBe('already_moved');
    expect(await settledCalls()).toEqual([[id, 'completed']]);
  });
});
