/**
 * question-hold-writers.test
 *
 * The other writers of Task.autoRunExcluded against a question hold, on a real
 * SQLite database (task 1654): a human PATCH takes the hold over, the
 * carve-out does not pass a hold-only exclusion on, the merge hand-off does
 * not interfere, and the hold itself (one transaction, conditional updates)
 * behaves on the real database. The split and approval-pause writers have
 * their own files (they need module mocks that conflict with this harness).
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

mock.module('../../communication/question-timeout-notifications', () => ({
  notifyQuestionHeld: async () => undefined,
  notifyQuestionWaitingHuman: async () => undefined,
}));
mock.module('../workflow-redispatch', () => ({
  REDISPATCH_DELAY_MS: 1000,
  scheduleWorkflowRedispatch: () => {},
}));

const { holdQuestionTask, releaseResolvedQuestionHolds } = await import('./question-hold');
const { QUESTION_HOLD_CAUSES } = await import('./question-hold-record');
const { updateTask } = await import('../../task/task-mutations');
const { carveOutGrowth } = await import('../plan-growth/plan-carve-out');
const { handOffExhaustedMerge } = await import('../merge-exhausted-handoff');

afterAll(dispose);

async function seedHeld(over: Record<string, unknown> = {}) {
  const theme = await db.theme.create({ data: { name: `t-${Math.random()}` } });
  const task = await db.task.create({
    data: {
      title: '保留されるタスク',
      status: 'todo',
      workflowStatus: 'awaiting_question',
      themeId: theme.id,
      ...over,
    },
  });
  const pause = await db.workflowTransition.create({
    data: {
      taskId: task.id,
      fromStatus: 'plan_created',
      toStatus: 'awaiting_question',
      actor: 'planner',
      cause: 'file_saved:question',
    },
  });
  const outcome = await holdQuestionTask({
    taskId: task.id,
    title: task.title,
    themeId: theme.id,
    observedUpdatedAt: task.updatedAt,
    pauseTransitionId: pause.id,
    reason: 'no_recommendation',
    minutes: 15,
  });
  return { task, theme, outcome };
}

const excluded = async (id: number) =>
  (await db.task.findUniqueOrThrow({ where: { id } })).autoRunExcluded;
const answer = (id: number, workflowStatus = 'plan_created') =>
  db.task.update({ where: { id }, data: { workflowStatus } });
const causesOf = async (taskId: number) =>
  (await db.workflowTransition.findMany({ where: { taskId }, orderBy: { id: 'asc' } })).map(
    (t) => t.cause,
  );

describe('the hold on a real database', () => {
  test('holds in one transaction and lifts after the question is answered', async () => {
    const { task, outcome } = await seedHeld();
    expect(outcome).toBe('held');
    expect(await excluded(task.id)).toBe(true);
    await answer(task.id);
    expect(await releaseResolvedQuestionHolds()).toBeGreaterThanOrEqual(1);
    expect(await excluded(task.id)).toBe(false);
    expect(await causesOf(task.id)).toContain(QUESTION_HOLD_CAUSES.released);
  });

  test('a human exclusion placed before the question is not turned into a hold', async () => {
    const { task, outcome } = await seedHeld({ autoRunExcluded: true });
    expect(outcome).toBe('already_excluded');
    await answer(task.id);
    await releaseResolvedQuestionHolds();
    expect(await excluded(task.id)).toBe(true);
  });
});

describe('a human PATCH (updateTask)', () => {
  test('excluding during a hold takes it over; the answer does not undo it', async () => {
    const { task } = await seedHeld();
    await updateTask(db, task.id, { autoRunExcluded: true });
    expect(await causesOf(task.id)).toContain(QUESTION_HOLD_CAUSES.expired);
    await answer(task.id);
    await releaseResolvedQuestionHolds();
    expect(await excluded(task.id)).toBe(true);
  });

  test('a PATCH racing a new hold never leaves an active hold over the human value', async () => {
    const theme = await db.theme.create({ data: { name: `t-${Math.random()}` } });
    const task = await db.task.create({
      data: {
        title: '競合',
        status: 'todo',
        workflowStatus: 'awaiting_question',
        themeId: theme.id,
      },
    });
    const pause = await db.workflowTransition.create({
      data: {
        taskId: task.id,
        fromStatus: 'plan_created',
        toStatus: 'awaiting_question',
        actor: 'planner',
        cause: 'file_saved:question',
      },
    });
    await Promise.all([
      updateTask(db, task.id, { autoRunExcluded: true }),
      holdQuestionTask({
        taskId: task.id,
        title: task.title,
        themeId: theme.id,
        observedUpdatedAt: task.updatedAt,
        pauseTransitionId: pause.id,
        reason: 'no_recommendation',
        minutes: 15,
      }),
    ]);
    await answer(task.id);
    await releaseResolvedQuestionHolds();
    expect(await excluded(task.id)).toBe(true);
  });

  test('a failed take-over aborts the PATCH', async () => {
    const { task } = await seedHeld();
    const failing = new Proxy(db, {
      get: (target, prop, receiver) =>
        prop === 'workflowTransition'
          ? {
              ...target.workflowTransition,
              findFirst: target.workflowTransition.findFirst.bind(target.workflowTransition),
              create: async () => {
                throw new Error('db down');
              },
            }
          : Reflect.get(target, prop, receiver),
    });
    await expect(updateTask(failing, task.id, { autoRunExcluded: false })).rejects.toThrow(
      'db down',
    );
    expect(await excluded(task.id)).toBe(true);
  });
});

describe('the carve-out writer', () => {
  async function carve(taskId: number) {
    const t = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    return carveOutGrowth({
      taskId,
      fromStatus: t.workflowStatus ?? 'plan_created',
      expectedUpdatedAt: t.updatedAt,
      sha256: `sha-${Math.random()}`,
      baselineFiles: ['a.ts'],
      addedFiles: ['b.ts'],
      origin: { kind: 'none', label: null, text: '' },
      redispatch: false,
      language: 'ja',
    });
  }
  const followUp = (taskId: number) =>
    db.task.findFirstOrThrow({
      where: { description: { startsWith: `範囲の切り出し元: #${taskId} / ` } },
    });

  test('a parent excluded only by a question hold does not pass the exclusion on', async () => {
    const { task } = await seedHeld();
    await answer(task.id, 'plan_created');
    expect((await carve(task.id)).result).toBe('carved');
    expect((await followUp(task.id)).autoRunExcluded).toBe(false);
  });

  test('a parent a human excluded keeps its follow-up excluded', async () => {
    const { task } = await seedHeld({ autoRunExcluded: true });
    await answer(task.id, 'plan_created');
    expect((await carve(task.id)).result).toBe('carved');
    expect((await followUp(task.id)).autoRunExcluded).toBe(true);
  });
});

describe('the merge hand-off writer (no interference)', () => {
  test('does nothing while held, excludes after the release, and the release pass keeps it', async () => {
    const { task, theme } = await seedHeld();
    await db.task.update({ where: { id: task.id }, data: { workflowStatus: 'verify_done' } });
    await db.workflowTransition.create({
      data: {
        taskId: task.id,
        fromStatus: 'verify_done',
        toStatus: 'verify_done',
        actor: 'system',
        cause: 'auto_merge_exhausted',
      },
    });

    expect(await handOffExhaustedMerge(db, task.id, theme.id)).toBe(false);

    await releaseResolvedQuestionHolds();
    expect(await excluded(task.id)).toBe(false);
    expect(await handOffExhaustedMerge(db, task.id, theme.id)).toBe(true);
    await releaseResolvedQuestionHolds();
    expect(await excluded(task.id)).toBe(true);
  });
});
