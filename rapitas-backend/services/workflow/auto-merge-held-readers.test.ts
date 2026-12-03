/**
 * auto-merge-held-readers.test
 *
 * An `auto_merge_held` record written on top of a task's history must not change
 * what the readers of "the latest transition" conclude (task 1741). Real SQLite,
 * so the `NOT cause in` conditions are really evaluated.
 */
import { describe, test, expect, mock, afterAll } from 'bun:test';
import { installSqliteJuryHarness } from './jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
mock.module('./auto-run/auto-run-notifications-shared', () => ({
  notifyOnce: mock(async () => {}),
  taskLabel: async () => 'task',
}));

const { readTaskAwaitingCi } = await import('./awaiting-ci-lookup');
const { handOffAfterAdvance } = await import('./workflow-runner-item-claim');
const { holdForRequiredMerge } = await import('./required-merge-hold');
const { attachAutoRunCardStatus } = await import('../task/auto-run-card-status');
const { gatherTaskState } = await import('./self-incident-evidence');
const { detectRepeatLoop } = await import('./incident-signature-repeat-loop');
const { resolveIterationBudgetForTask } = await import('./task-iteration-budget');
const { resolveLastProgressAt } = await import('./auto-run/auto-run-liveness');
const { isWorkflowProgressCause } = await import('../agents/orchestrator/auto-resume');
const { hasFreshVerifyRejection } = await import('./verify-self-repair');
const { wasVerifyValidationFailureJustRecorded } = await import('./workflow-cli-executor-helpers');
const { wasNonConvergenceCutoffJustRecorded } =
  await import('../../routes/workflow/handlers/file-save/shared');
const { VERIFY_NON_CONVERGENCE_CAUSE } = await import('./blocked-task-policy');

// NOTE: read at call time; a host that raises these thresholds would make the
// no-halt assertion pass without the exclusion.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('RAPITAS_ITERATION_')) delete process.env[name];
}

afterAll(dispose);

const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
// NOTE: a literal, not the constant — the test must fail (not crash on import) without the fix.
const HELD = 'auto_merge_held';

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

/** A hold record, newer than everything seeded. */
async function addHeld(taskId: number, reason = 'risk_hold') {
  await add(taskId, HELD, {
    createdAt: new Date(),
    metadata: JSON.stringify({ reason, detail: 'd', headSha: 'h' }),
  });
}

describe('the CI wait survives a hold record', () => {
  test('lookup, queue hand-off, duplicate hold and card badge', async () => {
    const theme = await db.theme.create({
      data: { name: 'ci', isDevelopment: true, workingDirectory: '/repo' },
    });
    const taskId = await seedTask({ themeId: theme.id });
    await add(taskId, 'verify_awaiting_required_merge');
    await addHeld(taskId);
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

    const card = {
      id: taskId,
      themeId: theme.id,
      parentId: null,
      status: 'in-progress',
      workflowStatus: 'verify_done',
      theme: { isDevelopment: true, workingDirectory: '/repo' },
      autoRunAwaitingCi: false,
    };
    await attachAutoRunCardStatus(db as never, [card]);
    expect(card.autoRunAwaitingCi).toBe(true);
  });
});

describe('only the hold record is skipped', () => {
  test('a task with nothing but hold records is not a CI wait', async () => {
    const taskId = await seedTask();
    await addHeld(taskId);

    expect(await readTaskAwaitingCi(taskId)).toBe(false);
  });

  test('a real step taken before a hold record still ends the wait', async () => {
    const taskId = await seedTask();
    await add(taskId, 'verify_awaiting_required_merge', { createdAt: ago(20 * MINUTE) });
    await add(taskId, 'ci_repair');
    await addHeld(taskId);

    expect(await readTaskAwaitingCi(taskId)).toBe(false);
  });
});

describe('repeat-loop detection does not count hold records', () => {
  test('incident evidence: three holds with different reasons', async () => {
    const taskId = await seedTask();
    const step = await add(taskId, 'phase_completed:implementer');
    for (const reason of ['draft', 'risk_hold', 'gate_error']) await addHeld(taskId, reason);

    const state = await gatherTaskState(
      { id: taskId, title: 't', updatedAt: new Date() },
      Date.now(),
      60 * MINUTE,
    );
    expect(state.latestTransitionCause).toBe('phase_completed:implementer');
    expect(state.windowedCauses.map((t) => t.cause)).toEqual(['phase_completed:implementer']);
    expect(
      detectRepeatLoop({ transitions: state.windowedCauses, nowMs: Date.now() + MINUTE }),
    ).toBeNull();
    expect(await resolveLastProgressAt(db as never, taskId, 0)).toBe(step.createdAt.getTime());
    expect(isWorkflowProgressCause(HELD)).toBe(false);
  });

  test('the iteration budget does not halt on hold records', async () => {
    // NOTE: not verify_done — that status is exempt from the no-progress halt anyway.
    const taskId = await seedTask({ workflowStatus: 'plan_approved' });
    const config = await db.developerModeConfig.create({ data: { taskId } });
    const session = await db.agentSession.create({ data: { configId: config.id } });
    const agent = await db.aIAgentConfig.create({ data: { agentType: 'claude-code', name: 'a' } });
    for (let i = 0; i < 3; i++) {
      await db.agentExecution.create({
        data: { sessionId: session.id, agentConfigId: agent.id, command: 'c', status: 'completed' },
      });
    }
    // The same reason on three heads: the shape that would read as a repeating cause.
    for (let i = 0; i < 3; i++) await addHeld(taskId, 'risk_hold');

    expect(await resolveIterationBudgetForTask(taskId, {})).toEqual({ shouldHalt: false });
  });
});

describe('"just recorded" readers still see the real latest step', () => {
  test('fresh verify rejection, validation failure and non-convergence cutoff', async () => {
    const rejected = await seedTask();
    await add(rejected, 'adversarial_review_failed');
    await addHeld(rejected);
    expect(await hasFreshVerifyRejection(rejected)).toBe(true);

    const failed = await seedTask();
    await add(failed, 'verify_validation_failed', { createdAt: ago(1000) });
    await addHeld(failed);
    expect(await wasVerifyValidationFailureJustRecorded(failed)).toBe(true);

    const cut = await seedTask();
    await add(cut, VERIFY_NON_CONVERGENCE_CAUSE, { createdAt: ago(1000) });
    await addHeld(cut);
    expect(await wasNonConvergenceCutoffJustRecorded(cut)).toBe(true);
  });
});
