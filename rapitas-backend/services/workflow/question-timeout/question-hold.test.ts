/**
 * question-hold.test
 *
 * Hold (exclusion + record + slot release + one notice), the guards around
 * it, and the release after the question is resolved by each path — while an
 * exclusion a human placed before or after the hold is never undone (task 1654).
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { createFakeDb, seedWaitingTask, type FakeDb } from './question-timeout.test-helpers';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db: FakeDb;

mock.module('../../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
// A proxy so each test's fresh fake db is what the module under test sees.
const prismaProxy = new Proxy({}, { get: (_t, key) => db[key as keyof FakeDb] });
mock.module('../../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));
const releaseThemeSlotMock = mock(() => Promise.resolve('head_removed'));
mock.module('../auto-run/parallel/theme-active-set', () => ({
  releaseThemeSlot: releaseThemeSlotMock,
}));
const notifyHeldMock = mock(() => Promise.resolve());
mock.module('../../communication/question-timeout-notifications', () => ({
  notifyQuestionHeld: notifyHeldMock,
  notifyQuestionWaitingHuman: mock(() => Promise.resolve()),
}));

const { holdQuestionTask, releaseResolvedQuestionHolds } = await import('./question-hold');
const { expireQuestionHold, QUESTION_HOLD_CAUSES } = await import('./question-hold-record');

beforeEach(() => {
  db = createFakeDb(() => new Date(1_000_000));
  releaseThemeSlotMock.mockReset().mockResolvedValue('head_removed');
  notifyHeldMock.mockReset().mockResolvedValue(undefined);
});

function holdInput(over: Record<string, unknown> = {}) {
  const task = db.tasks[0];
  const pause = db.transitions[0];
  return {
    taskId: task.id,
    title: task.title,
    themeId: task.themeId,
    observedUpdatedAt: task.updatedAt,
    pauseTransitionId: pause.id,
    reason: 'no_recommendation' as const,
    minutes: 15,
    ...over,
  };
}

const causes = () => db.transitions.map((t) => t.cause);

describe('holdQuestionTask', () => {
  test('excludes, records, cancels waiting items, frees the slot and notifies once', async () => {
    seedWaitingTask(db);
    db.queueItems.push(
      { id: 1, taskId: 1, status: 'queued' },
      { id: 2, taskId: 1, status: 'waiting_approval' },
      { id: 3, taskId: 1, status: 'completed' },
    );

    expect(await holdQuestionTask(holdInput())).toBe('held');

    expect(db.tasks[0].autoRunExcluded).toBe(true);
    const hold = db.transitions.find((t) => t.cause === QUESTION_HOLD_CAUSES.held);
    expect(hold?.toStatus).toBe('question_timeout');
    expect(JSON.parse(hold!.metadata)).toEqual({
      pauseTransitionId: 1,
      reason: 'no_recommendation',
      themeId: 7,
    });
    expect(db.queueItems.map((q) => q.status)).toEqual(['cancelled', 'cancelled', 'completed']);
    expect(releaseThemeSlotMock).toHaveBeenCalledWith(prismaProxy, 7, 1, 'released');
    expect(notifyHeldMock).toHaveBeenCalledTimes(1);
  });

  test('the latest awaiting_question pause is still the original question after a hold', async () => {
    seedWaitingTask(db);
    await holdQuestionTask(holdInput());
    const latestPause = await db.workflowTransition.findFirst({
      where: { taskId: 1, toStatus: 'awaiting_question' },
    });
    expect(latestPause?.cause).toBe('file_saved:question');
  });

  test('free_text is held the same way', async () => {
    seedWaitingTask(db);
    expect(await holdQuestionTask(holdInput({ reason: 'free_text' }))).toBe('held');
    expect(db.tasks[0].autoRunExcluded).toBe(true);
  });

  test('a task without a theme is held without a slot release', async () => {
    seedWaitingTask(db, { themeId: null });
    expect(await holdQuestionTask(holdInput())).toBe('held');
    expect(releaseThemeSlotMock).not.toHaveBeenCalled();
  });

  test('a running queue item defers the hold', async () => {
    seedWaitingTask(db);
    db.queueItems.push({ id: 1, taskId: 1, status: 'running' });
    expect(await holdQuestionTask(holdInput())).toBe('running');
    expect(db.tasks[0].autoRunExcluded).toBe(false);
    expect(causes()).not.toContain(QUESTION_HOLD_CAUSES.held);
  });

  test('a task already excluded by a human gets no hold row', async () => {
    seedWaitingTask(db, { autoRunExcluded: true });
    expect(await holdQuestionTask(holdInput())).toBe('already_excluded');
    expect(causes()).not.toContain(QUESTION_HOLD_CAUSES.held);
    expect(notifyHeldMock).not.toHaveBeenCalled();
  });

  test('a task changed since it was read (updatedAt differs) is not held', async () => {
    seedWaitingTask(db);
    expect(await holdQuestionTask(holdInput({ observedUpdatedAt: new Date(5) }))).toBe('changed');
    expect(db.tasks[0].autoRunExcluded).toBe(false);
  });

  test('a failed hold-row write rejects inside the transaction (the database rolls the exclusion back)', async () => {
    seedWaitingTask(db);
    db.failures.transitionCreate = true;
    // The fake has no rollback, so prove the write order: the row write throws inside the tx.
    await expect(holdQuestionTask(holdInput())).rejects.toThrow('transition write failed');
  });

  test('a failed slot release is retried by the next release pass', async () => {
    seedWaitingTask(db);
    releaseThemeSlotMock.mockRejectedValueOnce(new Error('cas lost'));
    expect(await holdQuestionTask(holdInput())).toBe('held');
    releaseThemeSlotMock.mockClear();
    await releaseResolvedQuestionHolds();
    expect(releaseThemeSlotMock).toHaveBeenCalledTimes(1);
    expect(db.tasks[0].autoRunExcluded).toBe(true);
  });
});

/** Simulate how each path moves the task out of awaiting_question. */
const RESOLUTION_PATHS: [string, string, string, string][] = [
  ['人の回答', 'user', 'intake_question_answered', 'draft'],
  ['監督の回答（system）', 'system', 'question_answered', 'plan_approved'],
  ['計画の修正の依頼（revise-plan）', 'user', 'plan_revision_requested', 'research_done'],
  ['状態の手動の変更', 'user', 'manual_status_change', 'in_progress'],
];

async function resolveQuestion(actor: string, cause: string, toStatus: string) {
  db.tasks[0].workflowStatus = toStatus;
  db.tasks[0].updatedAt = new Date(2_000_000);
  await db.workflowTransition.create({
    data: { taskId: 1, fromStatus: 'awaiting_question', toStatus, actor, cause, metadata: '{}' },
  });
}

describe('releaseResolvedQuestionHolds', () => {
  test.each(RESOLUTION_PATHS)('%s で解けた保留は自動実行に戻る', async (_n, actor, cause, to) => {
    seedWaitingTask(db);
    await holdQuestionTask(holdInput());
    await resolveQuestion(actor, cause, to);

    expect(await releaseResolvedQuestionHolds()).toBe(1);
    expect(db.tasks[0].autoRunExcluded).toBe(false);
    expect(causes()).toContain(QUESTION_HOLD_CAUSES.released);
    // Idempotent: a second pass lifts nothing.
    expect(await releaseResolvedQuestionHolds()).toBe(0);
  });

  test('a hold whose question is still waiting is kept', async () => {
    seedWaitingTask(db);
    await holdQuestionTask(holdInput());
    expect(await releaseResolvedQuestionHolds()).toBe(0);
    expect(db.tasks[0].autoRunExcluded).toBe(true);
  });

  test('resolved then paused again on a new question is released', async () => {
    seedWaitingTask(db);
    await holdQuestionTask(holdInput());
    await db.workflowTransition.create({
      data: {
        taskId: 1,
        fromStatus: 'plan_approved',
        toStatus: 'awaiting_question',
        actor: 'implementer',
        cause: 'file_saved:question',
        metadata: '{}',
      },
    });
    expect(await releaseResolvedQuestionHolds()).toBe(1);
    expect(db.tasks[0].autoRunExcluded).toBe(false);
  });

  test('a human exclusion placed before the question is never undone', async () => {
    seedWaitingTask(db, { autoRunExcluded: true });
    await holdQuestionTask(holdInput());
    await resolveQuestion('user', 'intake_question_answered', 'draft');
    expect(await releaseResolvedQuestionHolds()).toBe(0);
    expect(db.tasks[0].autoRunExcluded).toBe(true);
  });

  test('a human exclusion placed after the hold (PATCH expires it) is never undone', async () => {
    seedWaitingTask(db);
    await holdQuestionTask(holdInput());
    await expireQuestionHold(db, 1, 'operator_patch');
    db.tasks[0].autoRunExcluded = true;
    await resolveQuestion('user', 'intake_question_answered', 'draft');
    expect(await releaseResolvedQuestionHolds()).toBe(0);
    expect(db.tasks[0].autoRunExcluded).toBe(true);
  });

  test('a read failure lifts nothing', async () => {
    seedWaitingTask(db);
    await holdQuestionTask(holdInput());
    await resolveQuestion('user', 'intake_question_answered', 'draft');
    db.failures.transitionRead = true;
    await expect(releaseResolvedQuestionHolds()).rejects.toThrow();
    expect(db.tasks[0].autoRunExcluded).toBe(true);
  });
});
