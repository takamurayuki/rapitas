/**
 * workflow-orchestrator.replan.fixture
 *
 * Module mocks and mutable state for workflow-orchestrator.replan.test.ts.
 * Split from the test file for the file-size limit (task 1669).
 */
import { mock } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// NOTE: the start guards read the restart-wait file from the data dir; without an empty one these
// tests fail whenever the running server is waiting for a restart.
process.env.RAPITAS_DATA_DIR = mkdtempSync(join(tmpdir(), 'rapitas-replan-guard-test-'));

export const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

export function makeTask(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    title: 'Test task',
    updatedAt: new Date(0),
    description: null,
    workflowStatus: 'plan_approved',
    workflowMode: 'standard',
    workflowModeOverride: 'standard',
    status: 'in-progress',
    parentId: null,
    themeId: 1,
    complexityScore: 70,
    autoApprovePlan: false,
    estimatedHours: null,
    priority: null,
    labels: null,
    goals: null,
    constraints: null,
    acceptanceCriteria: null,
    theme: { id: 1, workingDirectory: '/tmp', category: { id: 1 } },
    ...overrides,
  };
}

export const roleConfig = {
  role: 'implementer',
  isEnabled: true,
  systemPromptKey: null,
  modelId: null,
  agentConfigId: 1,
  agentConfig: {
    id: 1,
    agentType: 'claude-code',
    name: 'Test Agent',
    modelId: 'claude-haiku-4-5-20251001',
    apiKeyEncrypted: null,
    endpoint: null,
  },
};

export const taskFindUniqueMock = mock(() => Promise.resolve(makeTask()));
export const taskUpdateMock = mock(() => Promise.resolve({}));
export const workflowTransitionCountMock = mock(() => Promise.resolve(0));

export const mockPrisma = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(mockPrisma),
  task: {
    findUnique: taskFindUniqueMock,
    update: taskUpdateMock,
    updateMany: mock(() => Promise.resolve({ count: 1 })),
  },
  // Role agent pins are no longer read (2026-11-20): the agent comes from the
  // recommender. Hand back the role fixture's agent so these tests keep
  // exercising the same config.
  aIAgentConfig: {
    findUnique: async () =>
      (
        (await (mockPrisma.workflowRoleConfig.findFirst as (a: unknown) => Promise<unknown>)({
          where: { role: 'implementer' },
        })) as {
          agentConfig?: unknown;
        } | null
      )?.agentConfig ?? null,
  },
  workflowRoleConfig: { findFirst: mock(() => Promise.resolve(roleConfig)) },
  systemPrompt: { findFirst: mock(() => Promise.resolve(null)) },
  workflowTransition: {
    findFirst: async () => null,
    count: workflowTransitionCountMock,
    // The hold's reason row is written through the transaction; observe it like a recorded row.
    create: async ({ data }: { data: Record<string, unknown> }) =>
      (recordTransitionMock as (row: unknown) => Promise<void>)(data),
  },
};

mock.module('./role-recommender', () => ({
  recommendAgentForRole: async () => ({ agentConfigId: 1 }),
}));
mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../config', () => ({
  prisma: mockPrisma,
  ensureDatabaseConnection: () => Promise.resolve(),
  logger: noopLogger,
  createLogger: () => noopLogger,
  getDbProvider: () => 'postgresql',
  getInsensitiveMode: () => ({}),
  getProjectRoot: () => '/tmp/rapitas-test',
}));
mock.module('../../config/database', () => ({
  prisma: mockPrisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));

export const planFileContent: { current: string | null } = { current: null };
export const archiveWorkflowFileMock = mock(() => Promise.resolve(false));
mock.module('./workflow-file-utils', () => ({
  resolveWorkflowDir: mock(() =>
    Promise.resolve({ dir: '/tmp/wf/1', taskId: 1, categoryId: 0, themeId: 1 }),
  ),
  deleteWorkflowDir: mock(() => Promise.resolve(true)),
  readWorkflowFile: mock(() => Promise.resolve(planFileContent.current)),
  writeWorkflowFile: mock(() => Promise.resolve()),
  archiveWorkflowFile: archiveWorkflowFileMock,
  cleanupRootWorkflowFiles: mock(() => Promise.resolve()),
  looksLikeAgentLog: mock(() => false),
  sliceFromReportHeading: mock((text: string) => text),
  extractMarkdownFromOutput: mock(() => null),
}));
mock.module('./workflow-context-builder', () => ({
  buildRoleContext: mock(() => Promise.resolve('context')),
  researchModeDirective: mock(() => ''),
  applyPlanModeDirective: mock((_role: unknown, content: string) => content),
}));
export const executeCLIAgentMock = mock(() =>
  Promise.resolve({ success: true, role: 'implementer', status: 'verify_done' }),
);
mock.module('./workflow-agent-executor', () => ({
  executeCLIAgent: executeCLIAgentMock,
  executeAPIAgent: mock(() =>
    Promise.resolve({ success: true, role: 'implementer', status: 'verify_done' }),
  ),
}));
mock.module('../agents/task-execution-lock', () => ({
  getTaskExecutionCancellationVersion: () => 0,
  getTaskExecutionLockOwner: () => Symbol.for('test-workflow-lock'),
  DEFAULT_LOCK_TTL_MS: 30 * 60 * 1000,
  WORKFLOW_LOCK_TTL_MS: 30 * 60 * 1000,
  acquireTaskExecutionLock: mock(() => true),
  releaseTaskExecutionLock: mock(() => {}),
  isTaskExecutionLocked: mock(() => true),
}));
mock.module('../../routes/ai/system-prompts/default-prompts', () => ({
  CORE_DEFAULT_PROMPTS: [],
  WORKFLOW_DEFAULT_PROMPTS: [],
  DEFAULT_SYSTEM_PROMPTS: [],
}));
export const isPlanReusable = { current: false };
mock.module('./phase-output-validator', () => ({
  looksLogPolluted: mock(() => false),
  validateResearch: mock(() => ({ ok: true })),
  validatePlan: mock(() => ({ ok: true })),
  validateVerify: mock(() => ({ ok: true })),
  isReusableArtifact: mock(() => isPlanReusable.current),
}));
export const recordTransitionMock = mock(() => Promise.resolve());
mock.module('./transition-recorder', () => ({
  recordTransition: recordTransitionMock,
}));
export const workflowModeForTest = { current: 'standard' };
mock.module('./workflow-mode-config', () => ({
  getModeSettings: mock(() =>
    Promise.resolve({ hasPlanPhase: true, hasReviewPhase: false, hasAutoVerify: false }),
  ),
  buildTransitions: mock(() => ({
    plan_approved: { role: 'implementer', nextStatus: 'verify_done', outputFile: 'verify' },
  })),
  selectProvisionalMode: mock(() => Promise.resolve(workflowModeForTest.current)),
}));
mock.module('./role-provider-resolver', () => ({
  inferProviderFromModelId: mock(() => 'claude'),
  resolveRoleProviderPreferences: mock(() => Promise.resolve({})),
}));
mock.module('../ai/agent-fallback', () => ({
  agentTypeToProvider: mock(() => 'claude'),
  providerToAgentTypes: mock(() => ['claude-code']),
  findAgentConfigForProvider: mock(() => Promise.resolve(null)),
  findFallbackAgentConfig: mock(() => Promise.resolve(null)),
}));
export const createNotificationMock = mock(() => Promise.resolve({}));
mock.module('../communication/notification-service', () => ({
  createNotification: createNotificationMock,
}));
export const scheduleWorkflowRedispatchMock = mock(() => {});
mock.module('./workflow-redispatch', () => ({
  REDISPATCH_DELAY_MS: 1000,
  scheduleWorkflowRedispatch: scheduleWorkflowRedispatchMock,
}));

// Probe stage (task 673) always succeeds here — these tests exercise the
// implementer plan-validity guard, not probe behavior.
mock.module('./workflow-orchestrator-preflight-probe', () => ({
  runPreflightProbe: mock(() => Promise.resolve({ done: false })),
}));

// Controllable overlap-hold guard (task 802): default not-held so existing
// tests are unaffected; two tests below flip this to prove guardPlanValidity
// now runs BEFORE guardImplementOverlap in workflow-orchestrator.ts.
export const overlapHeld = { current: false };
export const guardImplementOverlapMock = mock(() =>
  Promise.resolve(
    overlapHeld.current
      ? {
          done: true as const,
          result: {
            success: true,
            role: 'implementer',
            status: 'plan_approved',
            skipped: true,
            held: 'open auto-PR still changes test.ts',
          },
        }
      : { done: false as const },
  ),
);
mock.module('./workflow-orchestrator-overlap-guard', () => ({
  guardImplementOverlap: guardImplementOverlapMock,
  isImplementOverlapHoldEnabled: () => true,
  isOverlapHeld: () => false,
  resetOverlapGuardState: () => {},
}));

// Import AFTER all mock.module calls.
export const { WorkflowOrchestrator } = await import('./workflow-orchestrator');

export function resetSingleton() {
  (WorkflowOrchestrator as unknown as { instance: unknown }).instance = undefined;
}
