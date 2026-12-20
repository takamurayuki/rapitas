/**
 * completion-outcome.entries.test
 *
 * Task 2095: every automatic completion entrance records the task's outcome
 * exactly once. Each case drives a PRODUCTION entrance against real SQLite;
 * only `recordTaskOutcome` (and external services) are stubbed, and the stub
 * writes the `task_outcome` row so the de-duplication runs for real.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from './jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

const warns: string[] = [];
const logger = {
  info: () => {},
  debug: () => {},
  error: () => {},
  warn: (_o: unknown, message?: string) => {
    warns.push(String(message ?? _o));
  },
};
mock.module('../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => 'backend.log',
}));

const calls: Array<[number, string]> = [];
let recorderThrows = false;
mock.module('./outcome-telemetry', () => ({
  findOutcomeModel: async () => null,
  readWorkflowArtifacts: async () => [],
  recentThemeEscalation: async () => 0,
  recordTaskOutcome: async (taskId: number, finalStatus: string) => {
    calls.push([taskId, finalStatus]);
    if (recorderThrows) throw new Error('recorder down');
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
mock.module('./auto-merge-task-guard', () => ({
  canContinueAutoMerge: async () => true,
  checkPreMergeDecision: async () => ({ proceed: true }),
}));
mock.module('./auto-merge-notify', () => ({ notify: async () => {} }));
mock.module('../notes/deliverables/deliverable-create', () => ({
  createDeliverableForTask: async () => 'skipped',
}));
const realPolicy = await import('./automation-policy');
mock.module('./automation-policy', () => ({
  ...realPolicy,
  resolveAutomationPolicy: async () => ({
    autoCommit: true,
    autoCreatePR: true,
    autoMergePR: true,
  }),
}));
const realPrLink = await import('../github/pr-link');
mock.module('../github/pr-link', () => ({ ...realPrLink, resolveIntegrationId: async () => 1 }));
const realMergeOps = await import('../agents/orchestrator/git-operations/pr/pr-merge-ops');
mock.module('../agents/orchestrator/git-operations/pr/pr-merge-ops', () => ({
  ...realMergeOps,
  readAuthoritativeMergeState: async () => ({
    number: 7,
    state: 'MERGED',
    mergedAt: '2026-12-19T00:00:00Z',
    baseRefName: 'develop',
  }),
}));
mock.module('./learning/workflow-learning-optimizer', () => ({
  recordWorkflowCompletion: async () => {},
}));
mock.module('../memory/task-knowledge-extractor', () => ({
  extractKnowledgeFromTask: async () => {},
  reflectOnFailure: async () => {},
}));
mock.module('../memory/idea-extractor', () => ({ extractIdeasFromExecutionLog: async () => {} }));
mock.module('../analytics/temporal-debugger', () => ({ recordReasoningTrace: async () => {} }));

const { completeTaskRow } = await import('./auto-merge-completion');
const { handleGreenPr } = await import('./auto-merge-steps/merge-step');
const { recoverMergedTasks } = await import('./auto-merge-recovery');
const { completeReviewedTask } = await import('./requirement-replan-commit');
const { finalizeReviewedVerify } = await import('./verify-gate-finalize');
const { replanSnapshotDigest } = await import('./requirement-replan-evidence');
const { readReviewedPlanPolicy } = await import('./reviewed-plan-policy');
const { onTaskCompleted } = await import('../notes/deliverables/deliverable-completion');
const { runVerifyCompletionSideEffects } =
  await import('../../routes/workflow/handlers/file-save/verify-commit-pr-side-effects');

afterAll(dispose);
beforeEach(() => {
  calls.length = 0;
  warns.length = 0;
  recorderThrows = false;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The recorder runs in the background: wait for the first call, then for extras. */
async function settledCalls(): Promise<Array<[number, string]>> {
  for (let i = 0; i < 100 && calls.length === 0; i += 1) await sleep(10);
  await sleep(150);
  return calls;
}

async function seedTask(over: Record<string, unknown> = {}): Promise<number> {
  const task = await db.task.create({
    data: { title: 't', status: 'in-progress', workflowStatus: 'verify_done', ...over },
  });
  for (const fileType of ['plan', 'verify']) {
    await db.workflowFile.create({
      data: { taskId: task.id, fileType, content: `# ${fileType}`, sha256: 's', sizeBytes: 1 },
    });
  }
  return task.id;
}

/** A receipt whose digest matches the task as it is in the database now. */
async function receiptFor(taskId: number) {
  const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
  const planPolicy = await readReviewedPlanPolicy(
    db as never,
    task.workflowMode ?? 'comprehensive',
  );
  const snapshotDigest = replanSnapshotDigest({
    title: task.title,
    description: task.description ?? '',
    goals: [],
    constraints: [],
    acceptanceCriteria: [],
    planPolicy,
    plan: '# plan',
    verify: '# verify',
  });
  return {
    taskId,
    executionId: null,
    evaluatedUpdatedAt: task.updatedAt,
    review: {
      snapshotDigest,
      durationMs: 1,
      tokensUsed: 1,
      modelName: null,
      verdict: { kind: 'no_mismatch' as const, reason: 'ok' },
    },
  };
}

describe('completion entrances record the outcome once', () => {
  test('completeTaskRow records the outcome once', async () => {
    const id = await seedTask();
    expect(await completeTaskRow(id)).toBe(true);
    expect(await settledCalls()).toEqual([[id, 'completed']]);
  });

  test('second watcher pass does not record again', async () => {
    const id = await seedTask();
    expect(await completeTaskRow(id)).toBe(true);
    await settledCalls();
    expect(await completeTaskRow(id)).toBe(false);
    expect(await settledCalls()).toEqual([[id, 'completed']]);
  });

  test('no-change confirmation records once', async () => {
    const id = await seedTask();
    const result = await completeReviewedTask(db as never, await receiptFor(id), {
      cause: 'verify_no_change_confirmed',
    });
    expect(result.committed).toBe(true);
    expect(await settledCalls()).toEqual([[id, 'completed']]);
  });

  test('CLI verify_passed records once', async () => {
    const id = await seedTask();
    await finalizeReviewedVerify(await receiptFor(id), 1, 'verify_passed');
    expect(await settledCalls()).toEqual([[id, 'completed']]);
  });

  test('HTTP completion plus side effects records once', async () => {
    const id = await seedTask();
    await completeReviewedTask(db as never, await receiptFor(id), { cause: 'verify_passed' });
    // Same order as verify-commit-pr-pipeline: complete, then the side effects.
    runVerifyCompletionSideEffects(id, '# verify');
    expect(await settledCalls()).toEqual([[id, 'completed']]);
  });

  test('pr mode CI green records once', async () => {
    const id = await seedTask();
    const outcome = await handleGreenPr(
      { taskId: id, prNumber: 7, mode: 'pr' } as never,
      async () => false,
    );
    expect(outcome).toBe('completed');
    expect(await settledCalls()).toEqual([[id, 'completed']]);
  });

  test('auto merge recovery records once', async () => {
    await db.gitHubIntegration.create({
      data: { id: 1, repositoryUrl: 'u', repositoryName: 'repo', ownerName: 'acme' },
    });
    const id = await seedTask({ githubPrId: 7, workingDirectory: process.cwd() });
    await db.gitHubPullRequest.create({
      data: {
        integrationId: 1,
        prNumber: 7,
        title: 'pr',
        state: 'open',
        headBranch: 'h',
        baseBranch: 'develop',
        authorLogin: 'a',
        url: 'u',
        linkedTaskId: id,
        lastSyncedAt: new Date(),
      },
    });
    expect(await recoverMergedTasks()).toEqual([id]);
    expect(await settledCalls()).toEqual([[id, 'completed']]);
  });

  test('a throwing recordTaskOutcome warns once and completion succeeds', async () => {
    const id = await seedTask();
    recorderThrows = true;
    expect(await completeTaskRow(id)).toBe(true);
    await settledCalls();
    expect(warns.filter((w) => w.includes('outcome'))).toHaveLength(1);
    expect((await db.task.findUniqueOrThrow({ where: { id } })).status).toBe('done');
  });

  test('manual completion is not recorded', async () => {
    const id = await seedTask({ status: 'done' });
    onTaskCompleted(id, 'manual', { recorded: true, db: db as never });
    await sleep(200);
    expect(calls).toEqual([]);
  });
});
