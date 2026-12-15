/**
 * Verification gate hold writes: the reason row and durable-write fault injection.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Args = { data: Record<string, unknown> };

const taskUpdate = mock((_args: Args) => Promise.resolve({}));
const sessionUpdate = mock(() => Promise.resolve({}));
const rowCreate = mock((_args: Args) => Promise.resolve({}));
const mockPrisma = {
  $transaction: (fn: (tx: unknown) => unknown): unknown => fn(mockPrisma),
  workflowTransition: { create: rowCreate },
  task: {
    update: taskUpdate,
    findUnique: mock(() =>
      Promise.resolve({ updatedAt: new Date(0), status: 'in-progress', workflowStatus: 'x' }),
    ),
  },
  agentSession: { update: sessionUpdate },
  agentExecutionConfig: { findUnique: mock(() => Promise.resolve(null)) },
};

let verifierThrows = false;

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: mockPrisma,
}));
mock.module('../../config/logger', () => {
  const stub = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  return { createLogger: () => stub, logger: stub };
});
const createNotification = mock((_input: unknown) => Promise.resolve({}));
mock.module('../../services/communication/notification-service', () => ({
  createNotification,
  notifyTaskCompleted: () => Promise.resolve(),
  notifyAgentExecutionCompleted: () => Promise.resolve(),
  notifyApprovalRequested: () => Promise.resolve(),
  notifyAuthenticationFailure: () => Promise.resolve(),
  notifyPomodoroCompleted: () => Promise.resolve(),
  AUTH_FAILURE_NOTIFICATION_TITLE: 'Claude 認証切れ',
}));
mock.module('../../services/agents/verification/automated-verifier', () => ({
  runAutomatedVerification: () =>
    verifierThrows
      ? Promise.reject(new Error('tool crashed'))
      : Promise.resolve({
          ok: false,
          changedFiles: ['src/broken.ts'],
          checks: [{ name: 'typecheck', ran: true, ok: false, errorCount: 1, details: 'TS2322' }],
          summary: '1 new typecheck error in src/broken.ts',
        }),
  renderVerificationMarkdown: () => '# Verification',
  looksLikeBugFixTask: () => false,
  requiresTestsForTask: () => false,
}));

// verification-stop-record writes through the config barrel.
mock.module('../../config', () => ({
  prisma: mockPrisma,
  ensureDatabaseConnection: () => Promise.resolve(),
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  getDbProvider: () => 'sqlite',
  getInsensitiveMode: () => undefined,
  getProjectRoot: () => process.cwd(),
}));

const { runVerificationGate } =
  await import('../../services/agents/verification/verification-gate');
const { recordGateStop } = await import('../../services/workflow/publish/verification-stop-record');

const run = () => runVerificationGate(1, 'C:\\repo\\app\\.worktrees\\task-1', 10);
const flushNotification = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  verifierThrows = false;
  for (const m of [taskUpdate, sessionUpdate, rowCreate, createNotification]) {
    m.mockReset();
    m.mockImplementation(() => Promise.resolve({}));
  }
});

describe('verification gate — reason row', () => {
  test.each([
    ['a failed check', false, '1 new typecheck error'],
    ['a verifier crash', true, 'could not complete'],
  ])('%s writes exactly one row with the cause and the reason', async (_l, throws, summary) => {
    verifierThrows = throws;
    await run();
    expect(rowCreate).toHaveBeenCalledTimes(1);
    const row = rowCreate.mock.calls[0][0].data;
    expect(row).toMatchObject({ taskId: 1, cause: 'verification_gate_blocked', phase: 'verify' });
    const metadata = JSON.parse(row.metadata as string);
    expect(metadata).toMatchObject({ taskStatusTo: 'blocked', sessionId: 10 });
    expect(metadata.reason).toContain(summary);
  });

  // `hasFreshVerificationStop` reads the latest row, so the stop must still come after the hold.
  test('the verification stop recorded afterwards stays the latest row', async () => {
    const outcome = await run();
    await recordGateStop(1, outcome, 'publish refused');
    expect(rowCreate.mock.calls.map((c) => c[0].data.cause)).toEqual([
      'verification_gate_blocked',
      'verification_stopped',
    ]);
  });

  test('a row that cannot be written is escalated, not silently dropped', async () => {
    rowCreate.mockImplementation(() => Promise.reject(new Error('insert failed')));
    const outcome = await run();
    expect(outcome.ok).toBe(false);
    // Two hold attempts, then the recorder's two tries at keeping the unheld reason.
    const failed = rowCreate.mock.calls.map(
      (c) => JSON.parse(c[0].data.metadata as string).blockWriteFailed === true,
    );
    expect(failed).toEqual([false, false, true, true]);
    await flushNotification();
    expect(createNotification).toHaveBeenCalledTimes(1);
  });
});

describe('blockTaskForVerification — durable write fault injection', () => {
  test('retries the blocked-status write once on failure, then succeeds', async () => {
    taskUpdate.mockImplementationOnce(() => Promise.reject(new Error('transient DB error')));
    const outcome = await run();
    expect(outcome.ok).toBe(false);
    expect(taskUpdate).toHaveBeenCalledTimes(2);
    expect(rowCreate).toHaveBeenCalledTimes(1);
    // Write eventually landed — no need to escalate via notification.
    expect(createNotification).not.toHaveBeenCalled();
  });

  test('notifies when the blocked-status write fails on every attempt', async () => {
    taskUpdate.mockImplementation(() => Promise.reject(new Error('DB down')));
    const outcome = await run();
    expect(outcome.ok).toBe(false);
    expect(taskUpdate).toHaveBeenCalledTimes(2);
    // No hold row: only the reason is kept, and it must never read as a hold.
    expect(rowCreate).toHaveBeenCalledTimes(1);
    const kept = JSON.parse(rowCreate.mock.calls[0][0].data.metadata as string);
    expect(kept).toMatchObject({ blockWriteFailed: true });
    expect(kept.taskStatusTo).toBeUndefined();
    // FAIL-CLOSED ESCALATION: the loop-stopping write never landed — a human
    // must be notified instead of the task silently staying un-blocked.
    await flushNotification();
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(createNotification.mock.calls[0][0]).toEqual(
      expect.objectContaining({ metadata: expect.objectContaining({ taskId: 1 }) }),
    );
  });

  test('retries the session-failed write once on failure, then succeeds', async () => {
    sessionUpdate.mockImplementationOnce(() => Promise.reject(new Error('transient DB error')));
    const outcome = await run();
    expect(outcome.ok).toBe(false);
    expect(sessionUpdate).toHaveBeenCalledTimes(2);
  });

  test('does not throw when the session-failed write fails on every attempt', async () => {
    sessionUpdate.mockImplementation(() => Promise.reject(new Error('DB down')));
    // Must resolve (not reject) even though the session write never lands.
    const outcome = await run();
    expect(outcome.ok).toBe(false);
    expect(sessionUpdate).toHaveBeenCalledTimes(2);
  });
});
