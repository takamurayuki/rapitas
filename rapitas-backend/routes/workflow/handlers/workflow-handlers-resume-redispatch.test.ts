/**
 * workflow-handlers-resume-redispatch.test
 *
 * Tests for triggerReExecutionAfterAnswer (intake question re-run) and
 * triggerRedispatchAfterResume (task 830: re-dispatch nudge after an
 * implementation-phase question is resolved).
 */
import { describe, expect, test, mock, beforeEach, afterAll } from 'bun:test';

// ---- prisma mock ----
const mockFindFirstExecution = mock(() => Promise.resolve<Record<string, unknown> | null>(null));
let reservation: { id: number; taskId: number; status: string } | null = null;
let occupied = false;
let releaseObserved: () => void = () => {};
const mockPrisma = {
  task: {
    findUnique: async () => ({ themeId: 35, workflowStatus: 'draft', status: 'in-progress' }),
  },
  themeAutoRun: { findFirst: async () => ({ status: 'paused_user' }) },
  workflowQueueItem: {
    findFirst: async () => reservation,
    count: async () => Number(occupied || reservation?.status === 'running'),
    create: async ({ data }: { data: { taskId: number; status: string } }) =>
      (reservation = { id: 1, ...data }),
    updateMany: async ({ data }: { data: { status: string } }) => {
      if (reservation?.status === 'running') Object.assign(reservation, data);
      releaseObserved();
      return { count: 1 };
    },
  },
  $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(mockPrisma),
  agentExecution: {
    findFirst: mockFindFirstExecution,
  },
};
// Task 1537's decision hold reconciles the inbox against the DB and GitHub; stubbed so this file stays in-memory.
const decisionHeld = mock(async (_taskId: number, _checkExclusion: boolean) => false);
const decisionReconcile = mock(async (_taskId: number, _reason: string) => {});
mock.module('./workflow-handlers-resume-decision-hold', () => ({
  redispatchHeldByDecision: decisionHeld,
  reconcileDecisionsAfterAnswer: decisionReconcile,
}));

mock.module('../../../config', () => ({
  prisma: mockPrisma,
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info() {}, error() {}, warn() {}, debug() {} }),
}));

// ---- fetch mock (the auto re-run's internal loopback call) ----
const mockFetch = mock(() => Promise.resolve(new Response(null, { status: 200 })));
const originalFetch = global.fetch;

// ---- task-resolver mock ----
const mockResolveTaskThemeId = mock(() =>
  Promise.resolve<{ id: number; themeId: number | null } | null>(null),
);
mock.module('../../../services/task/task-resolver', () => ({
  resolveTaskThemeId: mockResolveTaskThemeId,
}));

// ---- redispatch-nudge collaborators mock (task 830) ----
const mockEnqueue = mock(() => Promise.resolve({}));
mock.module('../../../services/workflow/workflow-queue', () => ({
  WorkflowQueueService: {
    getInstance: () => ({ enqueue: mockEnqueue, getMaxConcurrency: () => 1 }),
  },
}));
const mockGetAutoRunState = mock(() =>
  Promise.resolve<{ enabled: boolean; status: string; currentTaskId: number | null } | null>(null),
);
mock.module('../../../services/workflow/auto-run/theme-auto-run-service', () => ({
  getAutoRunState: mockGetAutoRunState,
}));
// Task 1629: the head write is a conditional claim; false = another writer changed the row.
const mockClaimHead = mock((_themeId: number, _expected: number | null, _taskId: number) =>
  Promise.resolve(true),
);
mock.module('../../../services/workflow/auto-run/head-claim/claim-theme-head', () => ({
  claimThemeHeadIfUnchanged: mockClaimHead,
}));

const mockAdvance = mock(() => Promise.resolve({ success: true }));
mock.module('../../../services/workflow/workflow-orchestrator', () => ({
  WorkflowOrchestrator: { getInstance: () => ({ advanceWorkflow: mockAdvance }) },
}));

const { triggerReExecutionAfterAnswer, triggerRedispatchAfterResume } =
  await import('./workflow-handlers-resume-redispatch');

beforeEach(() => {
  reservation = null;
  occupied = false;
  releaseObserved = () => {};
  mockAdvance.mockReset().mockResolvedValue({ success: true });
  mockFindFirstExecution.mockReset().mockResolvedValue(null);
  mockResolveTaskThemeId.mockReset().mockResolvedValue(null);
  mockEnqueue.mockReset().mockResolvedValue({});
  mockGetAutoRunState.mockReset().mockResolvedValue(null);
  mockClaimHead.mockReset().mockResolvedValue(true);
  mockFetch.mockReset().mockResolvedValue(new Response(null, { status: 200 }));
  global.fetch = mockFetch as unknown as typeof fetch;
});

afterAll(() => {
  global.fetch = originalFetch;
});

/** Task 1788: a busy head gets exactly one enqueue that carries the parked mark. */
function expectParkedEnqueue(taskId: number, themeId: number): void {
  expect(mockEnqueue).toHaveBeenCalledTimes(1);
  expect(mockEnqueue).toHaveBeenCalledWith({
    taskId,
    themeId,
    priority: 50,
    parkResult: expect.stringContaining('"kind":"decision"'),
  });
}

describe('triggerReExecutionAfterAnswer', () => {
  test.each(['成功', '失敗', '例外'])('回答ハンドラ経由の%sで実予約を解放する', async (outcome) => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseObserved = resolve;
    });
    mockAdvance.mockImplementationOnce(async () => {
      await pending;
      if (outcome === '例外') throw new Error('実行例外');
      return { success: outcome === '成功' };
    });
    expect(await triggerReExecutionAfterAnswer(512)).toBe('started');
    expect(reservation).toMatchObject({ taskId: 512, status: 'running' });
    expect(await triggerReExecutionAfterAnswer(513)).toBe('waiting_slot');
    expect(mockAdvance).toHaveBeenCalledTimes(1);
    finish();
    await released;
    expect(reservation).toMatchObject({ status: outcome === '成功' ? 'completed' : 'failed' });
  });
  test('uses workflow role selection instead of generic manual execution', async () => {
    await triggerReExecutionAfterAnswer(512);
    expect(mockAdvance).toHaveBeenCalledWith(512);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockFindFirstExecution).not.toHaveBeenCalled();
  });
  test('resumes only the answered task while its theme is disabled', async () => {
    mockResolveTaskThemeId.mockResolvedValue({ id: 512, themeId: 1 });
    mockGetAutoRunState.mockResolvedValue({ enabled: false, status: 'idle', currentTaskId: null });
    await triggerReExecutionAfterAnswer(512);
    expect(mockAdvance).toHaveBeenCalledWith(512);
    expect(mockClaimHead).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });
  test('task 1535: 一時停止テーマで枠が空いていなければ advance しない', async () => {
    occupied = true;
    expect(await triggerReExecutionAfterAnswer(512)).toBe('waiting_slot');
    expect(mockAdvance).not.toHaveBeenCalled();
  });
  test('task 1535: 一時停止テーマでも枠が空いていれば従来どおり advance する', async () => {
    expect(await triggerReExecutionAfterAnswer(512)).toBe('started');
    expect(mockAdvance).toHaveBeenCalledWith(512);
  });
  test('task 1535: 取得できて advance が例外でも回答は拒否されず started を返す', async () => {
    mockAdvance.mockRejectedValue(new Error('boom'));
    await expect(triggerReExecutionAfterAnswer(512)).resolves.toBe('started');
  });
  test('does not reject the persisted answer on workflow failure', async () => {
    mockAdvance.mockRejectedValue(new Error('workflow failed'));
    await expect(triggerReExecutionAfterAnswer(512)).resolves.toBe('started');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// Regression tests (task 830): task #829 sat at status='todo' with an
// advanced workflowStatus for 24+ minutes after its question was resolved
// because nothing re-dispatched it — ThemeAutoRun.currentTaskId was left
// untouched by the resume handler, so the task waited for the theme to
// happen to reselect it (or never did). The nudge below claims it back only
// when that is provably safe.
describe('triggerRedispatchAfterResume', () => {
  beforeEach(() => {
    mockResolveTaskThemeId.mockResolvedValue({ id: 829, themeId: 42 });
  });

  test('re-enqueues and claims the task when the theme is idle (no current task)', async () => {
    mockGetAutoRunState.mockResolvedValue({
      enabled: true,
      status: 'running',
      currentTaskId: null,
    });

    await triggerRedispatchAfterResume(829);

    expect(mockEnqueue).toHaveBeenCalledWith({ taskId: 829, themeId: 42, priority: 50 });
    expect(mockClaimHead).toHaveBeenCalledWith(42, null, 829);
  });

  test('re-enqueues when the theme already tracks this exact task as current', async () => {
    mockGetAutoRunState.mockResolvedValue({ enabled: true, status: 'running', currentTaskId: 829 });

    await triggerRedispatchAfterResume(829);

    expect(mockEnqueue).toHaveBeenCalledWith({ taskId: 829, themeId: 42, priority: 50 });
    expect(mockClaimHead).toHaveBeenCalledWith(42, 829, 829);
  });

  test('never claims the theme when it is mid-flight on a DIFFERENT task (no concurrent agents)', async () => {
    mockGetAutoRunState.mockResolvedValue({ enabled: true, status: 'running', currentTaskId: 999 });

    await triggerRedispatchAfterResume(829);

    expectParkedEnqueue(829, 42);
    expect(mockClaimHead).not.toHaveBeenCalled();
  });

  test('task 1788: a busy head and a failing parked enqueue stay silent', async () => {
    mockGetAutoRunState.mockResolvedValue({ enabled: true, status: 'running', currentTaskId: 999 });
    mockEnqueue.mockRejectedValue(new Error('Task 829 is already in the queue'));

    await expect(triggerRedispatchAfterResume(829)).resolves.toBeUndefined();

    expect(mockClaimHead).not.toHaveBeenCalled();
  });

  test('task 1788: a busy head with an unreadable task row creates nothing and stays silent', async () => {
    mockGetAutoRunState.mockResolvedValue({ enabled: true, status: 'running', currentTaskId: 999 });
    const read = mockPrisma.task.findUnique;
    mockPrisma.task.findUnique = async () => {
      throw new Error('db locked');
    };
    try {
      await expect(triggerRedispatchAfterResume(829)).resolves.toBeUndefined();
    } finally {
      mockPrisma.task.findUnique = read;
    }

    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockClaimHead).not.toHaveBeenCalled();
  });

  test('task 1788: a busy head does not enqueue a task still waiting on a decision', async () => {
    mockGetAutoRunState.mockResolvedValue({ enabled: true, status: 'running', currentTaskId: 999 });
    decisionHeld.mockResolvedValueOnce(true);

    await triggerRedispatchAfterResume(829);

    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  test('does nothing when the theme has no auto-run state', async () => {
    mockGetAutoRunState.mockResolvedValue(null);

    await triggerRedispatchAfterResume(829);

    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  test('does nothing when auto-run is disabled for the theme', async () => {
    mockGetAutoRunState.mockResolvedValue({ enabled: false, status: 'idle', currentTaskId: null });

    await triggerRedispatchAfterResume(829);

    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  test('does nothing when the task has no theme', async () => {
    mockResolveTaskThemeId.mockResolvedValue({ id: 829, themeId: null });

    await triggerRedispatchAfterResume(829);

    expect(mockGetAutoRunState).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  // Judge finding (task 830 repair): claiming currentTaskId for a task that
  // was never actually enqueued would recreate the same desync this nudge
  // exists to close — the head claim must never fire on a failed enqueue.
  test('never claims currentTaskId when the enqueue call fails', async () => {
    mockGetAutoRunState.mockResolvedValue({
      enabled: true,
      status: 'running',
      currentTaskId: null,
    });
    mockEnqueue.mockRejectedValue(new Error('queue down'));

    await expect(triggerRedispatchAfterResume(829)).resolves.toBeUndefined();

    expect(mockClaimHead).not.toHaveBeenCalled();
  });

  test('task 1629: a lost head claim keeps the enqueue and does not throw', async () => {
    mockGetAutoRunState.mockResolvedValue({
      enabled: true,
      status: 'running',
      currentTaskId: null,
    });
    mockClaimHead.mockResolvedValue(false);

    await expect(triggerRedispatchAfterResume(829)).resolves.toBeUndefined();

    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    expect(mockClaimHead).toHaveBeenCalledTimes(1);
  });

  test('task 1629: a failing head claim (DB error) is swallowed after a successful enqueue', async () => {
    mockGetAutoRunState.mockResolvedValue({
      enabled: true,
      status: 'running',
      currentTaskId: null,
    });
    mockClaimHead.mockRejectedValue(new Error('db locked'));

    await expect(triggerRedispatchAfterResume(829)).resolves.toBeUndefined();

    expect(mockEnqueue).toHaveBeenCalledTimes(1);
  });
});

describe('intake answer under AutoRun', () => {
  test('requeues and rebases the current claim instead of using the forbidden manual route', async () => {
    mockResolveTaskThemeId.mockResolvedValue({ id: 894, themeId: 1 });
    mockGetAutoRunState.mockResolvedValue({ enabled: true, status: 'running', currentTaskId: 894 });
    await triggerReExecutionAfterAnswer(894);
    expect(mockEnqueue).toHaveBeenCalledWith({ taskId: 894, themeId: 1, priority: 50 });
    expect(mockClaimHead).toHaveBeenCalledWith(1, 894, 894);
    expect(mockFetch).not.toHaveBeenCalled();
  });
  test('does not take over another task or fall back to manual execution', async () => {
    mockResolveTaskThemeId.mockResolvedValue({ id: 894, themeId: 1 });
    mockGetAutoRunState.mockResolvedValue({ enabled: true, status: 'running', currentTaskId: 999 });
    await triggerReExecutionAfterAnswer(894);
    expectParkedEnqueue(894, 1);
    expect(mockClaimHead).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });
  test('failed enqueue cannot refresh the claim or launch a second execution', async () => {
    mockResolveTaskThemeId.mockResolvedValue({ id: 894, themeId: 1 });
    mockGetAutoRunState.mockResolvedValue({ enabled: true, status: 'running', currentTaskId: 894 });
    mockEnqueue.mockRejectedValue(new Error('queue unavailable'));
    await triggerReExecutionAfterAnswer(894);
    expect(mockClaimHead).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// Task 1537: the re-dispatch after an answer waits while the task still waits on a person.
describe('decision hold before re-dispatch', () => {
  beforeEach(() => {
    decisionHeld.mockReset().mockResolvedValue(false);
  });

  test('a held task is not enqueued or claimed on the auto-run path', async () => {
    mockResolveTaskThemeId.mockResolvedValue({ id: 829, themeId: 42 });
    mockGetAutoRunState.mockResolvedValue({
      enabled: true,
      status: 'running',
      currentTaskId: null,
    });
    decisionHeld.mockResolvedValue(true);
    await triggerRedispatchAfterResume(829);
    expect(decisionHeld).toHaveBeenCalledWith(829, true);
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockClaimHead).not.toHaveBeenCalled();
  });

  test('a held task is not advanced on the manual path, which ignores the exclusion flag', async () => {
    decisionHeld.mockResolvedValue(true);
    await triggerReExecutionAfterAnswer(512);
    expect(decisionHeld).toHaveBeenCalledWith(512, false);
    expect(mockAdvance).not.toHaveBeenCalled();
  });

  test('not held: the auto-run re-dispatch enqueues as before', async () => {
    mockResolveTaskThemeId.mockResolvedValue({ id: 829, themeId: 42 });
    mockGetAutoRunState.mockResolvedValue({
      enabled: true,
      status: 'running',
      currentTaskId: null,
    });
    await triggerRedispatchAfterResume(829);
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
  });
});
