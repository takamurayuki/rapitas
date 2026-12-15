/** Covers the runner's terminal failures, vanished tasks and dequeue loop. */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { prepareRepairAcquisition } from './auto-run/ci-wait/ci-repair-preempt-park';
import {
  fakeThemeAutoRun,
  runningRow,
} from './auto-run/parallel/__tests__/fake-theme-auto-run.test-support';
import type { QueueItem } from './workflow-queue';
import type { WorkflowAdvanceResult } from './workflow-types';
import type { TaskWorkflowState } from '../task/task-resolver';

const errorMock = mock((..._a: unknown[]) => {});
const warnMock = mock((..._a: unknown[]) => {});
const infoMock = mock((..._a: unknown[]) => {});
const loggerMock = { info: infoMock, warn: warnMock, error: errorMock, debug: () => {} };

mock.module('../../config/logger', () => ({
  createLogger: () => loggerMock,
  logger: loggerMock,
  getBackendLogFilePath: () => '/tmp/fake-backend.log',
}));

const taskUpdateMock = mock((_args: { where: { id: number }; data: Record<string, unknown> }) =>
  Promise.resolve({}),
);

mock.module('../../config', () => ({
  prisma: {
    task: { findUnique: mock(() => Promise.resolve(null)), update: taskUpdateMock },
    userSettings: { findFirst: mock(() => Promise.resolve(null)) },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
  logger: loggerMock,
  createLogger: () => loggerMock,
  getDbProvider: () => 'postgresql',
  getInsensitiveMode: () => 'default',
  getProjectRoot: () => '/tmp/rapitas-test',
}));

const initialTaskRow: TaskWorkflowState = {
  id: 9,
  status: 'in-progress',
  workflowStatus: 'in_progress',
  workflowMode: null,
  parentId: 77,
};
let taskRow: TaskWorkflowState | null = initialTaskRow;
const resolveTaskWorkflowStateMock = mock(
  (): Promise<TaskWorkflowState | null> => Promise.resolve(taskRow),
);
const taskRowConfirmedAbsentMock = mock(() => Promise.resolve(false));

mock.module('../task/task-resolver', () => ({
  resolveTaskWorkflowState: resolveTaskWorkflowStateMock,
  resolveTaskForPlanApproval: mock(() => Promise.resolve(null)),
  resolveTaskWithTheme: mock(() => Promise.resolve(null)),
  resolveTaskWithThemeAndCategory: mock(() => Promise.resolve(null)),
  resolveTaskForExecution: mock(() => Promise.resolve(null)),
  resolveTaskWorkingDirectory: mock(() => Promise.resolve(null)),
  resolveTaskTitle: mock(() => Promise.resolve(null)),
  resolveTaskThemeId: mock(() => Promise.resolve(null)),
  resolveTaskForComplexityAnalysis: mock(() => Promise.resolve(null)),
  resolveTaskSubtaskInfo: mock(() => Promise.resolve(null)),
  resolveTaskForAutoMerge: mock(() => Promise.resolve(null)),
  resolveTaskForLearning: mock(() => Promise.resolve(null)),
  taskRowConfirmedAbsent: taskRowConfirmedAbsentMock,
}));

let dequeueSequence: (QueueItem | Error)[] = [];
const dequeueMock = mock(async (): Promise<QueueItem | null> => {
  const next = dequeueSequence.shift();
  if (next === undefined) return null;
  if (next instanceof Error) throw next;
  return next;
});
const updateStatusMock = mock(
  (
    id: number,
    status: string,
    extra?: { currentPhase?: string; errorMessage?: string; result?: string },
  ) =>
    Promise.resolve({
      ...queueItem(id, 1),
      status,
      startedAt: null,
      currentPhase: extra?.currentPhase ?? 'in_progress',
      errorMessage: extra?.errorMessage ?? null,
    }),
);
const retryIfPossibleMock = mock(() => Promise.resolve(false));
let maxConcurrency = 2;
let phaseTimeoutMs = 5_000;

const queueMock = {
  getMaxConcurrency: () => maxConcurrency,
  dequeue: dequeueMock,
  updateStatus: updateStatusMock,
  retryIfPossible: retryIfPossibleMock,
  findByTaskId: mock(() => Promise.resolve(null)),
  notifyItemUpdate: () => {},
};

mock.module('./workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => queueMock },
}));

let advanceWorkflowImpl: (taskId: number) => Promise<WorkflowAdvanceResult> = () =>
  new Promise(() => {});
const advanceWorkflowMock = mock((taskId: number) => advanceWorkflowImpl(taskId));

mock.module('./workflow-orchestrator', () => ({
  WorkflowOrchestrator: { getInstance: () => ({ advanceWorkflow: advanceWorkflowMock }) },
}));

// Keep phase timing independent of the workstation's settings.
mock.module('../agents/execution-timeouts', () => ({
  DEFAULT_PHASE_TIMEOUT_MS: 30 * 60 * 1000,
  getPhaseTimeoutMs: () => phaseTimeoutMs,
  // Above the real floor (8 min): the verify preparation limit is derived from it (task 1860).
  getWorkflowLockTtlMs: () => 35 * 60 * 1000,
  getAgentTimeoutMs: () => 4000,
}));

mock.module('./workflow-runner-events', () => ({
  logPhaseTransition: mock(() => Promise.resolve()),
  broadcastRunnerStatus: mock(() => {}),
  broadcastItemUpdate: mock(() => {}),
}));

const stopTaskAgentsMock = mock(() => Promise.resolve({ stoppedCount: 0, executionIds: [] }));

mock.module('../agents/stop-task-agents', () => ({
  stopTaskAgents: stopTaskAgentsMock,
  stopThemeAgents: mock(() => Promise.resolve({ stoppedCount: 0, executionIds: [] })),
}));

const onSubtaskCompletedMock = mock(() => Promise.resolve());

mock.module('./subtask-completion-handler', () => ({
  onSubtaskCompleted: onSubtaskCompletedMock,
  isSubtaskFinished: () => true,
  isSubtaskFailed: () => false,
  isSubtaskPassed: () => true,
  isParentFinalizable: () => true,
}));

const { WorkflowRunner } = await import('./workflow-runner');
const phaseClock = await import('./phase-clock-signal').catch(() => null);

function resetMocks(): void {
  errorMock.mockClear();
  warnMock.mockClear();
  infoMock.mockClear();
  taskUpdateMock.mockClear();
  updateStatusMock.mockClear();
  retryIfPossibleMock.mockClear();
  dequeueMock.mockClear();
  advanceWorkflowMock.mockClear();
  stopTaskAgentsMock.mockClear();
  onSubtaskCompletedMock.mockClear();
  resolveTaskWorkflowStateMock.mockClear();
  taskRowConfirmedAbsentMock.mockReset().mockResolvedValue(false);
  dequeueSequence = [];
  maxConcurrency = 2;
  phaseTimeoutMs = 5_000;
  advanceWorkflowImpl = () => new Promise(() => {});
  taskRow = initialTaskRow;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitUntil: not met within ${timeoutMs}ms`);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

function queueItem(id: number, taskId: number): QueueItem {
  return {
    id,
    taskId,
    orchestraSessionId: null,
    priority: 0,
    status: 'running',
    currentPhase: 'in_progress',
    dependencies: [],
    retryCount: 0,
    maxRetries: 3,
    errorMessage: null,
    queuedAt: new Date(),
    startedAt: new Date(),
    completedAt: null,
  };
}

beforeEach(() => {
  resetMocks();
  (WorkflowRunner as unknown as { instance: unknown }).instance = undefined;
});

async function runQueuedItem(item: QueueItem | Error): Promise<void> {
  const runner = WorkflowRunner.getInstance();
  dequeueSequence = [item];
  runner.startProcessing(60_000);
  // Give registration a turn before testing for an empty active set.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await waitUntil(() => runner.getStatus().activeItems === 0);
  await runner.stopProcessing();
}

describe('WorkflowRunner — terminal failure propagation', () => {
  test('a subtask that exhausts its retry budget is marked failed and its parent notified', async () => {
    advanceWorkflowImpl = () => Promise.reject(new Error('agent crashed hard'));
    retryIfPossibleMock.mockResolvedValueOnce(false);
    const item = queueItem(50, taskRow.id);

    await runQueuedItem(item);

    expect(updateStatusMock).toHaveBeenCalledWith(item.id, 'failed', {
      errorMessage: 'agent crashed hard',
    });
    expect(taskUpdateMock).toHaveBeenCalledWith({
      where: { id: taskRow.id },
      data: { status: 'failed', completedAt: expect.any(Date) },
    });
    expect(onSubtaskCompletedMock).toHaveBeenCalledWith(taskRow.id);
  });

  test('a non-subtask terminal failure does not touch task.status or the parent hook', async () => {
    taskRow = { ...taskRow, parentId: null };
    advanceWorkflowImpl = () => Promise.reject(new Error('boom'));
    retryIfPossibleMock.mockResolvedValueOnce(false);
    const item = queueItem(51, taskRow.id);

    await runQueuedItem(item);

    expect(taskUpdateMock).not.toHaveBeenCalled();
    expect(onSubtaskCompletedMock).not.toHaveBeenCalled();
  });
});

describe('WorkflowRunner — vanished-task guard (task 651)', () => {
  test('a confirmed-absent task row is cancelled without consuming a retry', async () => {
    taskRow = null;
    taskRowConfirmedAbsentMock.mockResolvedValueOnce(true);
    const item = queueItem(70, 648);

    await runQueuedItem(item);

    expect(updateStatusMock).toHaveBeenCalledWith(
      item.id,
      'cancelled',
      expect.objectContaining({ errorMessage: expect.stringContaining('648') }),
    );
    expect(retryIfPossibleMock).not.toHaveBeenCalled();
  });

  test('a null lookup with taskRowConfirmedAbsent=false (indeterminate) still throws and retries as before', async () => {
    taskRow = null;
    taskRowConfirmedAbsentMock.mockResolvedValueOnce(false);
    retryIfPossibleMock.mockResolvedValueOnce(false);
    const item = queueItem(71, 9);

    await runQueuedItem(item);

    expect(updateStatusMock).toHaveBeenCalledWith(item.id, 'failed', {
      errorMessage: 'Task 9 not found',
    });
  });
});

describe('WorkflowRunner — non-runnable phase result is a skip, not a failure', () => {
  async function runOnePhase(error: string, itemId: number): Promise<void> {
    advanceWorkflowImpl = () =>
      Promise.resolve({ success: false, error } as unknown as WorkflowAdvanceResult);
    retryIfPossibleMock.mockResolvedValueOnce(false);
    const runner = WorkflowRunner.getInstance();
    dequeueSequence = [queueItem(itemId, 9)];
    runner.startProcessing(60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await waitUntil(() => runner.getStatus().activeItems === 0);
    await runner.stopProcessing();
  }

  const phaseFailedWarns = () =>
    warnMock.mock.calls.filter((c) => String(c[1] ?? c[0]).includes('Phase failed'));

  test('awaiting_question refusal is logged below WARN', async () => {
    await runOnePhase('ステータス "awaiting_question" では次のフェーズを実行できません', 80);
    expect(phaseFailedWarns()).toHaveLength(0);
    expect(retryIfPossibleMock).toHaveBeenCalled();
  });

  test('a genuine phase failure still logs at WARN', async () => {
    await runOnePhase('role has no agent assigned', 81);
    expect(phaseFailedWarns()).toHaveLength(1);
  });
});

describe('WorkflowRunner — processQueue dequeue loop', () => {
  test('stops dequeuing once activeExecutions reaches maxConcurrency', async () => {
    maxConcurrency = 2;
    const itemA = queueItem(60, 1);
    const itemB = queueItem(61, 2);
    const itemC = queueItem(62, 3);
    dequeueSequence = [itemA, itemB, itemC];

    const runner = WorkflowRunner.getInstance();
    runner.startProcessing(60_000);
    await waitUntil(() => runner.getStatus().activeItems === 2);

    // The 3rd candidate must be left in the queue — only 2 dequeue calls consumed.
    expect(dequeueSequence).toEqual([itemC]);
    expect(dequeueMock).toHaveBeenCalledTimes(2);

    await runner.stopProcessing();
  });

  test('a dequeue error is logged and does not start any execution', async () => {
    const runner = WorkflowRunner.getInstance();
    await runQueuedItem(new Error('db connection lost'));

    expect(runner.getStatus().activeItems).toBe(0);
    expect(
      errorMock.mock.calls.some((c) => {
        const obj = c[0] as { err?: unknown } | undefined;
        return obj?.err instanceof Error && obj.err.message === 'db connection lost';
      }),
    ).toBe(true);
  });
});

test('既存のタイムアウトが B を再試行にすると CI 修正 A を先に取り出せる', async () => {
  phaseTimeoutMs = 80;
  taskRow = { ...taskRow, parentId: null };
  // The phase limit counts from the verifier's start (task 1860), so the hung run must start.
  advanceWorkflowImpl = (taskId) => {
    phaseClock?.notifyAgentStarting(taskId);
    return new Promise(() => {});
  };
  const victim = { ...queueItem(90, taskRow.id), themeId: 1, result: null as string | null };
  const repair = {
    ...queueItem(91, 12),
    themeId: 1,
    status: 'queued',
    result: JSON.stringify({
      ciRepairAdmission: { transitionId: 3, attempt: 1, state: 'pending', victimItemId: victim.id },
    }),
  };
  const { model } = fakeThemeAutoRun([runningRow({ currentTaskId: victim.taskId })]);
  const task = { themeId: 1, status: 'in-progress', workflowStatus: 'in_progress', parentId: null };
  const tx = {
    userSettings: { findFirst: async () => null },
    themeAutoRun: model,
    task: { findUnique: async () => task },
    agentSession: { findFirst: async () => null },
    workflowTransition: {
      findFirst: async () => ({
        id: 3,
        cause: 'ci_repair',
        toStatus: 'in_progress',
        metadata: '{"attempt":1}',
      }),
    },
    workflowQueueItem: {
      count: async () => 0,
      findMany: async ({
        where,
      }: {
        where: { taskId?: unknown; status?: unknown; OR?: unknown };
      }) => (where.taskId ? [victim] : where.OR ? [{ ...repair, dependencies: '[]' }] : []),
      findUnique: async ({ where }: { where: { id: number } }) =>
        where.id === victim.id ? victim : repair,
      findUniqueOrThrow: async () => repair,
      updateMany: async ({ where, data }: { where: { id: number }; data: object }) => {
        Object.assign(where.id === victim.id ? victim : repair, data);
        return { count: 1 };
      },
    },
  };
  retryIfPossibleMock.mockImplementationOnce(async () => {
    Object.assign(victim, { status: 'queued', startedAt: null, retryCount: 1 });
    for (const candidate of [victim, repair]) {
      if ((await prepareRepairAcquisition(tx as never, candidate, 1)).allowed) {
        dequeueSequence.push(candidate);
        break;
      }
    }
    return true;
  });
  await runQueuedItem(victim);
  expect(retryIfPossibleMock).toHaveBeenCalledWith(victim.id, expect.stringMatching(/timeout/i));
  expect(dequeueSequence.map((item) => item.id)).toEqual([repair.id]);
  expect(JSON.parse(victim.result ?? '{}').ciRepairYield).toMatchObject({
    phase: 'in_progress',
    state: 'parked',
  });
});
