/**
 * workflow-runner-phases-mocks
 *
 * Module mocks and shared fixtures for workflow-runner.phases.test. Importing
 * this file installs the mocks; import the runner dynamically afterwards.
 */
import { mock, afterAll } from 'bun:test';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { QueueItem } from '../../services/workflow/workflow-queue';
import type { WorkflowAdvanceResult } from '../../services/workflow/workflow-types';
import type { TaskWorkflowState, TaskForPlanApproval } from '../../services/task/task-resolver';

// 実環境の再起動待ちでテストのdequeueが拒否されないよう、状態ファイルを隔離する。
// guardedStart本体は差し替えず、空の状態でフェーズ処理を実行する。
const previousDataDir = process.env.RAPITAS_DATA_DIR;
const testDataDir = mkdtempSync(join(tmpdir(), 'rapitas-runner-phases-'));
process.env.RAPITAS_DATA_DIR = testDataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = previousDataDir;
  rmdirSync(testDataDir);
});

export const warnMock = mock((..._a: unknown[]) => {});
const loggerMock = { info: () => {}, warn: warnMock, error: () => {}, debug: () => {} };

mock.module('../../config/logger', () => ({
  createLogger: () => loggerMock,
  logger: loggerMock,
  getBackendLogFilePath: () => '/tmp/fake-backend.log',
}));

/** Rows and sequences a test sets before running a pass. */
export const fixtures = {
  userSettingsRow: null as Record<string, unknown> | null,
  planApprovalRow: null as TaskForPlanApproval | null,
  resolveWorkflowStateSequence: [] as (TaskWorkflowState | null)[],
  dequeueSequence: [] as QueueItem[],
  decisionStatus: 'pass' as 'pass' | 'conflict' | 'hold',
};
export const taskUpdateMock = mock(
  (_args: { where: { id: number }; data: Record<string, unknown> }) => Promise.resolve({}),
);
const prismaMock = {
  task: { findUnique: mock(() => Promise.resolve(null)), update: taskUpdateMock },
  userSettings: { findFirst: mock(() => Promise.resolve(fixtures.userSettingsRow)) },
};

mock.module('../../config', () => ({
  prisma: prismaMock,
  ensureDatabaseConnection: () => Promise.resolve(),
  logger: loggerMock,
  createLogger: () => loggerMock,
  getDbProvider: () => 'postgresql',
  getInsensitiveMode: () => 'default',
  getProjectRoot: () => '/tmp/rapitas-test',
}));

export const resolveTaskWorkflowStateMock = mock(
  (): Promise<TaskWorkflowState | null> =>
    Promise.resolve(fixtures.resolveWorkflowStateSequence.shift() ?? null),
);
const resolveTaskForPlanApprovalMock = mock(() => Promise.resolve(fixtures.planApprovalRow));

mock.module('../../services/task/task-resolver', () => ({
  resolveTaskWorkflowState: resolveTaskWorkflowStateMock,
  resolveTaskForPlanApproval: resolveTaskForPlanApprovalMock,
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
  taskRowConfirmedAbsent: mock(() => Promise.resolve(false)),
}));

const dequeueMock = mock(
  async (): Promise<QueueItem | null> => fixtures.dequeueSequence.shift() ?? null,
);
export const updateStatusMock = mock(
  (
    id: number,
    status: string,
    extra?: { currentPhase?: string; errorMessage?: string; result?: string },
  ) =>
    Promise.resolve({
      id,
      taskId: 1,
      status,
      currentPhase: extra?.currentPhase ?? 'in_progress',
      priority: 0,
      dependencies: [],
      retryCount: 0,
      maxRetries: 3,
      errorMessage: extra?.errorMessage ?? null,
      queuedAt: new Date(),
      startedAt: null,
      completedAt: null,
      orchestraSessionId: null,
    }),
);

export const queueMock = {
  getMaxConcurrency: () => 2,
  dequeue: dequeueMock,
  updateStatus: updateStatusMock,
  retryIfPossible: mock(() => Promise.resolve(false)),
  findByTaskId: mock(() => Promise.resolve(null)),
  notifyItemUpdate: () => {},
};

mock.module('../../services/workflow/workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => queueMock },
}));

export const advanceWorkflowMock = mock(
  (): Promise<WorkflowAdvanceResult> =>
    Promise.resolve({ success: true, role: 'researcher', status: 'in_progress', skipped: false }),
);

mock.module('../../services/workflow/workflow-orchestrator', () => ({
  WorkflowOrchestrator: { getInstance: () => ({ advanceWorkflow: advanceWorkflowMock }) },
  resolveWorkflowDir: mock(() => ''),
  readWorkflowFile: mock(() => Promise.resolve(null)),
  writeWorkflowFile: mock(() => Promise.resolve()),
  buildRoleContext: mock(() => ({})),
  callAnthropicAPI: mock(() => Promise.resolve('')),
  callOpenAIAPI: mock(() => Promise.resolve('')),
  decryptApiKey: mock(() => ''),
  resolveSystemPromptContent: mock(() => Promise.resolve('')),
}));

export const broadcastItemUpdateCalls: { event: string; phase: string }[] = [];
export const broadcastItemUpdateMock = mock(
  (_itemId: number, _taskId: number, event: string, phase: string) => {
    broadcastItemUpdateCalls.push({ event, phase });
  },
);

mock.module('../../services/workflow/workflow-runner-events', () => ({
  logPhaseTransition: mock(() => Promise.resolve()),
  broadcastRunnerStatus: mock(() => {}),
  broadcastItemUpdate: broadcastItemUpdateMock,
}));

mock.module('../../services/agents/stop-task-agents', () => ({
  stopTaskAgents: mock(() => Promise.resolve({ stoppedCount: 0, executionIds: [] })),
  stopThemeAgents: mock(() => Promise.resolve({ stoppedCount: 0, executionIds: [] })),
}));

export const onSubtaskCompletedMock = mock(() => Promise.resolve());

mock.module('../../services/workflow/subtask-completion-handler', () => ({
  onSubtaskCompleted: onSubtaskCompletedMock,
  isSubtaskFinished: () => true,
  isSubtaskFailed: () => false,
  isSubtaskPassed: () => true,
  isParentFinalizable: () => true,
}));

// NOTE: shouldAutoApprovePlan consults this module, which imports prisma from
// config/database directly — NOT the '../../config' mocked above. Unmocked, every
// auto-approve test opened a real PostgreSQL connection and waited for it to
// fail: instant in CI, ~5s on a dev machine, past runAndSettle's 3s deadline
// (#1208). The hold itself is covered by plan-auto-approve.plan-hold-notify.
mock.module('../../services/workflow/forbidden-change-plan-hold', () => ({
  PLAN_FORBIDDEN_CHANGE_HOLD_CAUSE: 'plan_forbidden_change_hold',
  buildOverrideInstruction: () => '',
  resolveForbiddenChangePlanHold: () => Promise.resolve(null),
}));

export const raiseDecisionQuestionMock = mock(() => Promise.resolve(true));
mock.module('../../services/workflow/plan-decision', () => ({
  evaluatePlanDecisions: () => Promise.resolve({ status: fixtures.decisionStatus }),
  raiseDecisionQuestion: raiseDecisionQuestionMock,
}));
