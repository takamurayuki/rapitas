/**
 * agent-worker-manager-mocks
 *
 * Shared module mocks for the AgentWorkerManager test files. Import this before
 * dynamically importing `agent-worker-manager`; it asserts nothing itself.
 */
import { mock } from 'bun:test';
import type { ChildProcess } from 'child_process';
import type { AgentExecutionResult } from '../../services/agents/base-agent';
import type { PendingRequest } from '../../services/agents/agent-worker/ipc';
import type { WorkerState } from '../../services/agents/agent-worker/lifecycle';

export const mockLoggerInstance = {
  info: mock(() => {}),
  debug: mock(() => {}),
  warn: mock(() => {}),
  error: mock(() => {}),
};

// Mirrors ALL real exports of config/logger.ts — mock.module is process-global,
// so a partial mock would break any other module loaded later in this run.
mock.module('../../config/logger', () => ({
  logger: mockLoggerInstance,
  createLogger: () => mockLoggerInstance,
  getBackendLogFilePath: mock(() => '/tmp/test-backend.log'),
}));

// Mirrors ALL real exports of config/index.ts (see database.ts / db-provider.ts).
mock.module('../../config', () => ({
  prisma: {},
  ensureDatabaseConnection: mock(async () => {}),
  logger: mockLoggerInstance,
  createLogger: () => mockLoggerInstance,
  getDbProvider: () => 'postgresql',
  getInsensitiveMode: () => ({}),
  getProjectRoot: mock(() => '/fake/project/root'),
}));

export const sendIPCRequestMock = mock(
  async (
    _workerProcess: ChildProcess | null,
    _isWorkerReady: boolean,
    _pendingRequests: Map<string, PendingRequest>,
    _generateId: () => string,
    _type: string,
    _data: Record<string, unknown>,
    _timeoutMs?: number,
  ): Promise<unknown> => undefined,
);

// Mirrors ALL real exports of agent-worker/ipc.ts.
mock.module('../../services/agents/agent-worker/ipc', () => ({
  sendIPCRequest: sendIPCRequestMock,
  handleIPCResponse: mock(() => {}),
  rejectAllPendingRequests: mock(() => {}),
}));

export const initializeWorkerMock = mock(async () => {});
export const gracefulShutdownMock = mock(async () => {});

// Mirrors ALL real exports of agent-worker/worker-shutdown.ts.
mock.module('../../services/agents/agent-worker/worker-shutdown', () => ({
  initializeWorker: initializeWorkerMock,
  gracefulShutdown: gracefulShutdownMock,
}));

export const mockExecuteTask = mock(
  async (): Promise<AgentExecutionResult> => ({
    success: true,
    output: '',
  }),
);
export const mockExecuteContinuation = mock(
  async (): Promise<AgentExecutionResult> => ({
    success: true,
    output: '',
  }),
);
export const mockExecuteContinuationWithLock = mock(
  async (): Promise<AgentExecutionResult> => ({
    success: true,
    output: '',
  }),
);
export const mockResumeInterruptedExecution = mock(
  async (): Promise<AgentExecutionResult> => ({
    success: true,
    output: '',
  }),
);
export const mockGetSessionExecutionsAsync = mock(async () => [] as unknown[]);
export const mockGetQuestionTimeoutInfoAsync = mock(async () => null);
export const mockGetActiveExecutionIdsAsync = mock(async () => [] as number[]);

// Mirrors ALL real exports of agent-worker/public-api.ts.
mock.module('../../services/agents/agent-worker/public-api', () => ({
  executeTask: mockExecuteTask,
  executeContinuation: mockExecuteContinuation,
  executeContinuationWithLock: mockExecuteContinuationWithLock,
  resumeInterruptedExecution: mockResumeInterruptedExecution,
  getSessionExecutionsAsync: mockGetSessionExecutionsAsync,
  getQuestionTimeoutInfoAsync: mockGetQuestionTimeoutInfoAsync,
  getActiveExecutionIdsAsync: mockGetActiveExecutionIdsAsync,
}));

export const mockCreateBranch = mock(async () => true);
export const mockCreateWorktree = mock(async () => '/tmp/worktree');
export const mockRemoveWorktree = mock(async () => true);
export const mockCleanupStaleWorktrees = mock(async () => 0);
export const mockCreateCommit = mock(async () => ({
  hash: 'h',
  branch: 'b',
  filesChanged: 0,
  additions: 0,
  deletions: 0,
}));
export const mockCreatePullRequest = mock(async () => ({ success: true }));
export const mockMergePullRequest = mock(async () => ({ success: true }));
export const mockGetGitDiff = mock(async () => '');
export const mockGetFullGitDiff = mock(async () => '');
export const mockGetDiff = mock(async () => [] as unknown[]);
export const mockRevertChanges = mock(async () => true);
export const mockCommitChanges = mock(async () => ({ success: true }));

// Mirrors ALL real exports of agent-worker/git-api.ts.
mock.module('../../services/agents/agent-worker/git-api', () => ({
  createBranch: mockCreateBranch,
  createWorktree: mockCreateWorktree,
  removeWorktree: mockRemoveWorktree,
  cleanupStaleWorktrees: mockCleanupStaleWorktrees,
  createCommit: mockCreateCommit,
  createPullRequest: mockCreatePullRequest,
  mergePullRequest: mockMergePullRequest,
  getGitDiff: mockGetGitDiff,
  getFullGitDiff: mockGetFullGitDiff,
  getDiff: mockGetDiff,
  revertChanges: mockRevertChanges,
  commitChanges: mockCommitChanges,
}));

/** What the mocked keep-list returns: non-empty, so a dropped hand-over is visible. */
export const KEEP_PATHS = ['/keep/.worktrees/task-1', '/keep/.worktrees/task-2'];
export const mockComputeWorktreeKeepPaths = mock(async (_baseDir: string) => KEEP_PATHS);

// NOTE: Without this the real module reads `<baseDir>/.worktrees`, so a machine that
// happens to have `/repo` on disk changes the result.
// Mirrors ALL real exports of services/agents/worktree-keep-list.ts.
mock.module('../../services/agents/worktree-keep-list', () => ({
  TERMINAL_STATUSES: ['done', 'completed', 'cancelled'],
  parseTaskIdFromWorktreeName: () => null,
  computeWorktreeKeepPaths: mockComputeWorktreeKeepPaths,
  liveTaskWorktreePaths: async () => new Set<string>(),
}));

/** Clear the call history and restore the implementations tests override. */
export function resetAgentWorkerManagerMocks(): void {
  sendIPCRequestMock.mockClear();
  initializeWorkerMock.mockClear();
  gracefulShutdownMock.mockClear();
  mockExecuteTask.mockClear();
  mockExecuteContinuation.mockClear();
  mockExecuteContinuationWithLock.mockClear();
  mockResumeInterruptedExecution.mockClear();
  mockGetSessionExecutionsAsync.mockClear();
  mockGetQuestionTimeoutInfoAsync.mockClear();
  mockGetActiveExecutionIdsAsync.mockClear();
  mockCreateBranch.mockClear();
  mockCreateWorktree.mockClear();
  mockRemoveWorktree.mockClear();
  mockCleanupStaleWorktrees.mockClear();
  mockCreateCommit.mockClear();
  mockCreatePullRequest.mockClear();
  mockMergePullRequest.mockClear();
  mockGetGitDiff.mockClear();
  mockGetFullGitDiff.mockClear();
  mockGetDiff.mockClear();
  mockRevertChanges.mockClear();
  mockCommitChanges.mockClear();
  mockComputeWorktreeKeepPaths.mockClear();
  sendIPCRequestMock.mockImplementation(async () => undefined);
  mockGetActiveExecutionIdsAsync.mockImplementation(async () => []);
  mockLoggerInstance.error.mockClear();
}

/**
 * A WorkerState as it is before any worker process exists.
 *
 * @returns A new state object / 新しい状態
 */
export function freshState(): WorkerState {
  return {
    workerProcess: null,
    pendingRequests: new Map<string, PendingRequest>(),
    isWorkerReady: false,
    isShuttingDown: false,
    healthCheckInterval: null,
    restartPromise: null,
    requestIdCounter: 0,
    readyResolve: null,
    cachedActiveCount: 0,
  };
}
