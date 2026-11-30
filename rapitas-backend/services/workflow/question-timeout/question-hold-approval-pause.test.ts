/**
 * question-hold-approval-pause.test
 *
 * The approval-pause writer and a question hold (task 1654): a hold alone is
 * not read as the operator's exclusion, a forbidden-change release takes the
 * hold over AFTER excluding (so the hold's release never undoes it), and a
 * failed take-over keeps the pause so the next pass retries.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { createFakeDb, seedWaitingTask, type FakeDb } from './question-timeout.test-helpers';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db: FakeDb;
const prismaProxy = new Proxy({}, { get: (_t, key) => db[key as keyof FakeDb] });
let forbiddenHold: unknown = null;

mock.module('../../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('../../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../transition-recorder', () => ({ recordTransition: async () => undefined }));
mock.module('../../observability', () => ({ logCycleEvent: () => {} }));
mock.module('../plan-approval-queue-sync', () => ({ isTaskPlanApproved: async () => false }));
mock.module('../forbidden-change-plan-hold', () => ({
  resolveForbiddenChangePlanHold: async () => forbiddenHold,
}));
mock.module('../plan-auto-approve', () => ({ isManualPlanApprovalHeld: async () => false }));
mock.module('../auto-run/parallel/theme-active-set', () => ({
  releaseThemeSlot: async () => 'head_removed',
}));
mock.module('../../communication/question-timeout-notifications', () => ({
  notifyQuestionHeld: async () => undefined,
  notifyQuestionWaitingHuman: async () => undefined,
}));

const { resolveApprovalPauseFacts, decideApprovalPauseRelease, releaseApprovalPause } =
  await import('../auto-run/approval-pause-release');
const { holdQuestionTask, releaseResolvedQuestionHolds } = await import('./question-hold');
const { QUESTION_HOLD_CAUSES } = await import('./question-hold-record');

const client = prismaProxy as never;

async function heldTaskAtPlanCreated() {
  seedWaitingTask(db);
  await holdQuestionTask({
    taskId: 1,
    title: 't',
    themeId: 7,
    observedUpdatedAt: db.tasks[0].updatedAt,
    pauseTransitionId: 1,
    reason: 'no_recommendation',
    minutes: 15,
  });
  // The question was answered and the plan is waiting for approval.
  db.tasks[0].workflowStatus = 'plan_created';
}

beforeEach(() => {
  db = createFakeDb(() => new Date(1_000_000));
  forbiddenHold = null;
});

describe('approval-pause-release and a question hold', () => {
  test('a hold alone is not the operator exclusion', async () => {
    await heldTaskAtPlanCreated();
    const facts = await resolveApprovalPauseFacts(1, 'paused_approval', client);
    expect(facts.autoRunExcluded).toBe(false);
    expect(decideApprovalPauseRelease(facts)).toBeNull();
  });

  test('a forbidden-change release takes the hold over; the question release keeps it excluded', async () => {
    await heldTaskAtPlanCreated();
    forbiddenHold = { paths: ['prisma/schema/task.prisma'] };
    const facts = await resolveApprovalPauseFacts(1, 'paused_approval', client);
    const release = decideApprovalPauseRelease(facts);
    expect(release).toEqual({ reason: 'forbidden_change_hold', excludeFromAutoRun: true });

    expect(await releaseApprovalPause(7, 1, release!, client)).toBe(true);
    expect(db.transitions.map((t) => t.cause)).toContain(QUESTION_HOLD_CAUSES.expired);

    await releaseResolvedQuestionHolds();
    expect(db.tasks[0].autoRunExcluded).toBe(true);
  });

  test('a failed take-over keeps the pause; the next pass excludes again', async () => {
    await heldTaskAtPlanCreated();
    forbiddenHold = { paths: ['prisma/schema/task.prisma'] };
    const release = decideApprovalPauseRelease(
      await resolveApprovalPauseFacts(1, 'paused_approval', client),
    )!;
    db.failures.transitionCreate = true;
    expect(await releaseApprovalPause(7, 1, release, client)).toBe(false);

    // Meanwhile the question release lifts the still-active hold.
    db.failures.transitionCreate = false;
    await releaseResolvedQuestionHolds();
    expect(db.tasks[0].autoRunExcluded).toBe(false);

    // The next approval pass sees a plain forbidden hold and excludes again.
    const next = decideApprovalPauseRelease(
      await resolveApprovalPauseFacts(1, 'paused_approval', client),
    )!;
    expect(next.excludeFromAutoRun).toBe(true);
    expect(await releaseApprovalPause(7, 1, next, client)).toBe(true);
    expect(db.tasks[0].autoRunExcluded).toBe(true);
  });
});
