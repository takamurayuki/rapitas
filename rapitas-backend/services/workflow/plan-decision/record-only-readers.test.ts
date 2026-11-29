/**
 * record-only-readers.test
 *
 * A description-update record written on top of a task's history must not change
 * what the readers of "the latest transition" conclude. Real SQLite, so the
 * `cause: { not }` conditions are really evaluated.
 */
import { describe, test, expect, mock, afterAll } from 'bun:test';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
const notifyOnce = mock(async () => {});
mock.module('../auto-run/auto-run-notifications-shared', () => ({
  notifyOnce,
  taskLabel: async () => 'task',
}));

const { buildDescriptionRecord } = await import('./description-record');
const { readTaskAwaitingCi } = await import('../awaiting-ci-lookup');
const { handOffAfterAdvance } = await import('../workflow-runner-item-claim');
const { holdForRequiredMerge } = await import('../required-merge-hold');
const { healOrphanedQuestionPause } = await import('../workflow-reconciler-question-pause');
const { settleStrandedRetryDrafts } = await import('../blocked-retry-handoff');
const { hasFreshVerifyRejection } = await import('../verify-self-repair');
const { wasVerifyValidationFailureJustRecorded } = await import('../workflow-cli-executor-helpers');
const { wasNonConvergenceCutoffJustRecorded } =
  await import('../../../routes/workflow/handlers/file-save/shared');
const { gatherTaskState } = await import('../self-incident-evidence');
const { isWorkflowProgressCause } = await import('../../agents/orchestrator/auto-resume');
const { resolveLastProgressAt } = await import('../auto-run/auto-run-liveness');
const { recordPlanHumanHold } = await import('../plan-human-hold');
const { resolveIterationBudgetForTask } = await import('../task-iteration-budget');
const { VERIFY_NON_CONVERGENCE_CAUSE } = await import('../blocked-task-policy');

afterAll(dispose);

const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);

async function seedTask(over: Record<string, unknown> = {}) {
  const task = await db.task.create({
    data: { title: 't', status: 'in-progress', workflowStatus: 'verify_done', ...over },
  });
  return task.id;
}

async function add(taskId: number, cause: string, over: Record<string, unknown> = {}) {
  return db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'verify_done',
      toStatus: 'verify_done',
      actor: 'system',
      cause,
      createdAt: ago(10 * MINUTE),
      ...over,
    },
  });
}

/** The record a description edit leaves, newer than everything seeded. */
async function addRecord(taskId: number) {
  const record = buildDescriptionRecord({
    before: '',
    after: '## 決定事項\n- A',
    source: 'task_update',
    workspaceId: null,
  })!;
  await db.workflowTransition.create({ data: { taskId, ...record } });
}

describe('the CI wait survives a description record', () => {
  test('lookup, queue hand-off and duplicate hold', async () => {
    const taskId = await seedTask();
    await add(taskId, 'verify_awaiting_required_merge');
    await addRecord(taskId);
    const theme = await db.theme.create({ data: { name: 'ci' } });
    const item = await db.workflowQueueItem.create({
      data: { taskId, themeId: theme.id, status: 'running', currentPhase: 'verify' },
    });

    expect(await readTaskAwaitingCi(taskId)).toBe(true);
    expect(await handOffAfterAdvance(item.id, taskId)).toBe(true);
    const moved = await db.workflowQueueItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(moved.currentPhase).toBe('ci_wait');
    expect(await holdForRequiredMerge({ taskId, fromStatus: 'verify_done', source: 'test' })).toBe(
      true,
    );
    expect(
      await db.workflowTransition.count({
        where: { taskId, cause: 'verify_awaiting_required_merge' },
      }),
    ).toBe(1);
  });
});

describe('"just recorded" readers still see the real latest step', () => {
  test('fresh verify rejection, validation failure and non-convergence cutoff', async () => {
    const rejected = await seedTask();
    await add(rejected, 'adversarial_review_failed');
    await addRecord(rejected);
    expect(await hasFreshVerifyRejection(rejected)).toBe(true);

    const failed = await seedTask();
    await add(failed, 'verify_validation_failed', { createdAt: new Date() });
    await addRecord(failed);
    expect(await wasVerifyValidationFailureJustRecorded(failed)).toBe(true);

    const cut = await seedTask();
    await add(cut, VERIFY_NON_CONVERGENCE_CAUSE, { createdAt: new Date() });
    await addRecord(cut);
    expect(await wasNonConvergenceCutoffJustRecorded(cut)).toBe(true);
  });

  test('the forbidden-change hold is notified once', async () => {
    const taskId = await seedTask({ workflowStatus: 'plan_created' });
    const hold = {
      paths: ['prisma/schema'],
      schemaPaths: ['prisma/schema'],
      protectedPaths: [],
      instruction: 'x',
      unreadable: false,
    };
    await recordPlanHumanHold(taskId, hold);
    await addRecord(taskId);
    await recordPlanHumanHold(taskId, hold);
    expect(notifyOnce).toHaveBeenCalledTimes(1);
  });
});

describe('reconcilers act as if the record were not there', () => {
  test('a dropped question pause is still restored', async () => {
    const taskId = await seedTask({ workflowStatus: 'research_done', updatedAt: ago(10 * MINUTE) });
    await db.workflowFile.create({
      data: { taskId, fileType: 'question', content: 'q', sha256: 'x', sizeBytes: 1 },
    });
    await add(taskId, 'file_saved:question', { toStatus: 'awaiting_question' });
    await addRecord(taskId);

    expect(await healOrphanedQuestionPause(Date.now())).toBe(1);
  });

  test('a stranded retry draft is still settled', async () => {
    const taskId = await seedTask({ status: 'todo', workflowStatus: 'draft', themeId: null });
    await add(taskId, 'blocked_auto_retry', { createdAt: ago(24 * 60 * MINUTE) });
    await addRecord(taskId);

    expect(await settleStrandedRetryDrafts(db as never, Date.now())).toBe(1);
  });
});

describe('observers do not count the record as a workflow step', () => {
  test('incident evidence, progress time and auto-resume', async () => {
    const taskId = await seedTask();
    const step = await add(taskId, 'phase_completed:implementer');
    await addRecord(taskId);

    const state = await gatherTaskState(
      { id: taskId, title: 't', updatedAt: new Date() },
      Date.now(),
      60 * MINUTE,
    );
    expect(state.latestTransitionCause).toBe('phase_completed:implementer');
    expect(state.timeline.map((t) => t.cause)).toEqual(['phase_completed:implementer']);
    expect(state.windowedCauses.map((t) => t.cause)).toEqual(['phase_completed:implementer']);
    expect(await resolveLastProgressAt(db as never, taskId, 0)).toBe(step.createdAt.getTime());
    expect(isWorkflowProgressCause('task_description_updated')).toBe(false);
  });

  test('a task awaiting merge with a PR is not turned into no-progress', async () => {
    const taskId = await seedTask({ githubPrId: 5 });
    const config = await db.developerModeConfig.create({ data: { taskId } });
    const session = await db.agentSession.create({ data: { configId: config.id } });
    const agent = await db.aIAgentConfig.create({ data: { agentType: 'claude-code', name: 'a' } });
    for (let i = 0; i < 3; i++) {
      await db.agentExecution.create({
        data: { sessionId: session.id, agentConfigId: agent.id, command: 'c', status: 'completed' },
      });
    }
    for (let i = 0; i < 3; i++) {
      await add(taskId, 'phase_failed:verifier', { createdAt: ago((9 - i) * MINUTE) });
    }
    await addRecord(taskId);

    expect(await resolveIterationBudgetForTask(taskId, {})).toEqual({ shouldHalt: false });
  });
});
