/**
 * theme-auto-run-scheduler.test-support.collaborator-mocks
 *
 * bun:test mock.module() definitions for theme-auto-run-scheduler's
 * data/infrastructure collaborators: prisma (config, re-exported from
 * theme-auto-run-scheduler.test-support.prisma-mocks), task-resolver,
 * workflow-queue, workflow-runner, agent-worker-manager, realtime-service,
 * backlog-task-promoter, dev-restart-on-dry, observability, transition-recorder,
 * and stop-task-agents. Split out of theme-auto-run-scheduler.test-support.ts
 * (task 765) to stay under the file-size ratchet; the barrel file re-exports
 * everything below so existing *.test.ts imports are unaffected.
 *
 * Not responsible for the scheduler's own decision-layer collaborators
 * (auto-run-selection, theme-auto-run-service, notifications, resource gate,
 * merge barrier) — see theme-auto-run-scheduler.test-support.decision-mocks.ts.
 */
import { mock } from 'bun:test';
import { observeTransitionRows } from './theme-auto-run-scheduler.test-support.prisma-mocks';

// Config/prisma doubles live in their own module (file-size limit); registered on import.
export {
  mockLogWarn,
  mockTaskCount,
  mockTaskFindMany,
  mockTaskUpdate,
  mockTaskFindUnique,
  mockQueueItemFindMany,
  mockAgentExecutionFindMany,
  mockThemeAutoRunUpdateMany,
  resumedThemes,
  mockThemeAutoRunCount,
  mockQueueItemFindFirst,
  mockQueueItemUpdateMany,
  mockResumeTransition,
  mockTransitionCount,
  mockWorkflowFileFindFirst,
  mockActivityLogCreate,
  mockUserSettingsFindFirst,
  mockThemeFindMany,
} from './theme-auto-run-scheduler.test-support.prisma-mocks';

// ---------------------------------------------------------------------------
// resume-tenure: only the backend boot time is replaced (default 0 = booted
// long ago), so the wall-clock backstop tests keep measuring their own stamps.
// ---------------------------------------------------------------------------
const realResumeTenure = await import('./resume-tenure');
export const mockBackendBootAt = mock(() => 0);
mock.module('./resume-tenure', () => ({
  ...realResumeTenure,
  backendBootAt: mockBackendBootAt,
}));

// ---------------------------------------------------------------------------
// event-loop-lag-watchdog mock (task 1040 — advanceTheme section registration)
// ---------------------------------------------------------------------------
export const mockMarkEventLoopSectionCalls: string[] = [];
export const mockReleaseEventLoopSection = mock(() => {});
export const mockMarkEventLoopSection = mock((name: string) => {
  mockMarkEventLoopSectionCalls.push(name);
  return mockReleaseEventLoopSection;
});

mock.module('../../system/event-loop-lag-watchdog', () => ({
  markEventLoopSection: mockMarkEventLoopSection,
}));

// ---------------------------------------------------------------------------
// task-resolver mocks
// ---------------------------------------------------------------------------
export const mockResolveTaskThemeId = mock(() =>
  Promise.resolve(null as { id: number; themeId: number | null } | null),
);
export const mockResolveTaskWorkflowState = mock(() =>
  Promise.resolve(
    null as {
      id: number;
      status: string;
      workflowStatus: string | null;
      workflowMode: string | null;
      parentId: number | null;
    } | null,
  ),
);
export const mockResolveTaskWorkingDirectory = mock(() =>
  Promise.resolve(
    null as {
      themeId: number | null;
      workingDirectory: string | null;
      theme: { workingDirectory: string | null } | null;
    } | null,
  ),
);

mock.module('../../task/task-resolver', () => ({
  resolveTaskWithTheme: mock(() => Promise.resolve(null)),
  resolveTaskWithThemeAndCategory: mock(() => Promise.resolve(null)),
  resolveTaskForExecution: mock(() => Promise.resolve(null)),
  resolveTaskWorkingDirectory: mockResolveTaskWorkingDirectory,
  resolveTaskWorkflowState: mockResolveTaskWorkflowState,
  resolveTaskTitle: mock(() => Promise.resolve(null)),
  resolveTaskThemeId: mockResolveTaskThemeId,
  resolveTaskForComplexityAnalysis: mock(() => Promise.resolve(null)),
  resolveTaskSubtaskInfo: mock(() => Promise.resolve(null)),
  resolveTaskForPlanApproval: mock(() => Promise.resolve(null)),
  resolveTaskForAutoMerge: mock(() => Promise.resolve(null)),
  resolveTaskForLearning: mock(() => Promise.resolve(null)),
}));

// ---------------------------------------------------------------------------
// workflow-queue / workflow-runner / agent-worker-manager / realtime-service
// ---------------------------------------------------------------------------
export const mockEnqueue = mock(() => Promise.resolve({}));
/** Receives the limit the tick resolves each pass (task 1543). */
export const mockSetAutoRunConcurrency = mock((_n: number) => {});

mock.module('../workflow-queue', () => ({
  WorkflowQueueService: {
    getInstance: () => ({
      setMaxConcurrency: () => {},
      setAutoRunConcurrency: mockSetAutoRunConcurrency,
      getMaxConcurrency: () => 1,
      enqueue: mockEnqueue,
      dequeue: () => Promise.resolve(null),
      updateStatus: () => Promise.resolve({}),
      retryIfPossible: () => Promise.resolve(false),
      cancel: () => Promise.resolve({}),
      updatePriority: () => Promise.resolve({}),
      getQueueState: () => Promise.resolve({}),
      getSessionItems: () => Promise.resolve([]),
      recoverStaleItems: () => Promise.resolve(0),
      findByTaskId: () => Promise.resolve(null),
    }),
  },
}));

export const mockStartProcessing = mock(() => {});

mock.module('../workflow-runner', () => ({
  WorkflowRunner: {
    getInstance: () => ({
      startProcessing: mockStartProcessing,
      stopProcessing: () => Promise.resolve(),
      abortTask: () => 0,
      getStatus: () => ({ activeItems: 0, queuedItems: 0, maxConcurrency: 1, isRunning: false }),
      resumeAfterApproval: () => Promise.resolve(true),
    }),
  },
}));

export const mockRevertChanges = mock(() => Promise.resolve(true));

mock.module('../../agents/agent-worker-manager', () => ({
  AgentWorkerManager: {
    getInstance: () => ({ revertChanges: mockRevertChanges }),
  },
}));

export const mockBroadcast = mock(() => {});

mock.module('../../communication/realtime-service', () => ({
  RealtimeService: class {},
  realtimeService: { broadcast: mockBroadcast },
}));

// ---------------------------------------------------------------------------
// backlog-task-promoter / dev-restart-on-dry / observability
// ---------------------------------------------------------------------------
export const mockHasPromotableBacklog = mock(() => Promise.resolve(false));
export const mockPromoteBacklogForTheme = mock(() => Promise.resolve(0));

mock.module('./backlog-task-promoter', () => ({
  hasPromotableBacklog: mockHasPromotableBacklog,
  promoteBacklogForTheme: mockPromoteBacklogForTheme,
}));

export const mockRecordStartupCommit = mock(() => Promise.resolve());
export const mockMaybeRestartForUpdate = mock(() => Promise.resolve(false));

mock.module('./dev-restart-on-dry', () => ({
  recordStartupCommit: mockRecordStartupCommit,
  maybeRestartForUpdate: mockMaybeRestartForUpdate,
}));

export const mockRecordTransition = mock(() => Promise.resolve());
observeTransitionRows(mockRecordTransition);
mock.module('../transition-recorder', () => ({ recordTransition: mockRecordTransition }));

/** Iteration-budget halt decision (task 881) — default within-budget so existing suites are unaffected. */
export const mockResolveIterationBudgetForTask = mock(() => Promise.resolve({ shouldHalt: false }));
mock.module('../task-iteration-budget', () => ({
  resolveIterationBudgetForTask: mockResolveIterationBudgetForTask,
}));

export const mockLogCycleEvent = mock(() => {});

mock.module('../../observability', () => ({
  logCycleEvent: mockLogCycleEvent,
  getCycleLogFilePath: () => '/tmp/rapitas-test/cycle.ndjson',
}));

// ---------------------------------------------------------------------------
// stop-task-agents (dynamically imported inside stopThemeExecution)
// ---------------------------------------------------------------------------
export const mockStopTaskAgents = mock(() =>
  Promise.resolve({ stoppedCount: 0, executionIds: [] }),
);
export const mockStopThemeAgents = mock(() =>
  Promise.resolve({ stoppedCount: 0, executionIds: [] }),
);

export const mockStopTaskTreeAgents = mock(() =>
  Promise.resolve({ stoppedCount: 0, executionIds: [] }),
);
mock.module('../../agents/stop-task-agents', () => ({
  stopTaskTreeAgents: mockStopTaskTreeAgents,
  stopTaskAgents: mockStopTaskAgents,
  stopThemeAgents: mockStopThemeAgents,
}));
