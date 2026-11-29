/**
 * workflow-orchestrator.budget-guard.test
 *
 * Task 1588 (受入条件3): the orchestrator asks the budget dispatch guard right
 * after routing the model. When the guard stops the launch, the agent is not
 * started (executeAgentWithFallback is not called) and the runner gets a
 * skipped result to park; when the guard passes, the agent starts once.
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const mockPrisma = {
  calendarBusyBlock: { findMany: async () => [] },
  calendarSyncState: {
    findFirst: async () => null,
    update: async () => ({}),
    create: async () => ({}),
  },
  task: { findUnique: async () => ({ workflowStatus: 'in_progress' }) },
  workflowQueueItem: { findFirst: async () => ({ id: 11 }) },
  activityLog: { create: async () => ({}) },
};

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
mock.module('../agents/task-execution-lock', () => ({
  getTaskExecutionCancellationVersion: () => 0,
  getTaskExecutionLockOwner: () => Symbol.for('budget-guard-test-lock'),
  DEFAULT_LOCK_TTL_MS: 30 * 60 * 1000,
  WORKFLOW_LOCK_TTL_MS: 30 * 60 * 1000,
  acquireTaskExecutionLock: mock(() => true),
  releaseTaskExecutionLock: mock(() => {}),
  isTaskExecutionLocked: mock(() => true),
}));

const transition = { role: 'verifier', nextStatus: 'verify_done' };
mock.module('./workflow-orchestrator-preflight', () => ({
  runPreflight: mock(async () => ({
    done: false,
    task: { id: 7, themeId: 1, theme: { workingDirectory: '/tmp' } },
    workflowMode: 'standard',
    currentStatus: 'in_progress',
    transition,
  })),
}));
mock.module('./workflow-orchestrator-plan-guard', () => ({
  guardPlanValidity: mock(async () => ({ done: false })),
}));
mock.module('./workflow-orchestrator-protected-path-guard', () => ({
  PROTECTED_PATH_ESCALATION_CAUSE: 'protected_path_mode_escalated',
  plannedChangeSection: () => '',
  guardProtectedPathMode: mock(async () => ({ done: false })),
}));
mock.module('./auto-run/parallel/recheck/recheck-gate', () => ({
  guardParallelRecheck: mock(async () => ({ done: false })),
}));
mock.module('./workflow-orchestrator-agent-prep', () => ({
  prepareAgentAndPrompt: mock(async () => ({
    done: false,
    roleConfig: null,
    agentConfig: { id: 1, modelId: null, agentType: 'codex' },
    systemPromptContent: '',
  })),
}));
mock.module('./workflow-orchestrator-preflight-probe', () => ({
  runPreflightProbe: mock(async () => ({ done: false })),
}));
const reconcile = mock(async () => {});
mock.module('./workflow-orchestrator-context', () => ({
  buildExecutionContext: mock(async () => 'context'),
  resolveEffectiveModel: mock(async () => 'gpt-6.1-sol'),
  reconcileTaskStatusBeforeRun: reconcile,
}));
const executeAgentWithFallback = mock(async () => ({
  success: true,
  role: 'verifier',
  status: 'verify_done',
}));
mock.module('./workflow-orchestrator-execute', () => ({ executeAgentWithFallback }));

let guardResult: Record<string, unknown> = { proceed: true };
const guardBudgetBeforeDispatch = mock(async (_p: Record<string, unknown>) => guardResult);
mock.module('./budget-dispatch-guard', () => ({
  guardBudgetBeforeDispatch,
  BUDGET_VERIFIER_TIER_HOLD: 'budget_verifier_tier_hold',
  BUDGET_VERIFIER_TIER_HELD_CAUSE: 'budget_verifier_tier_held',
}));

process.env.RAPITAS_IMPLEMENT_OVERLAP_HOLD = 'off';
process.env.RAPITAS_CALENDAR_GATE_ENABLED = 'false';

const { WorkflowOrchestrator } = await import('./workflow-orchestrator');

describe('WorkflowOrchestrator.advanceWorkflow — budget guard stage', () => {
  beforeEach(() => {
    guardBudgetBeforeDispatch.mockClear();
    executeAgentWithFallback.mockClear();
    reconcile.mockClear();
  });

  it('does not start the verifier when the guard stops it', async () => {
    guardResult = {
      proceed: false,
      reason: 'budget_verifier_tier_hold',
      detail: 'verifier のモデル gpt-6.1-sol（standard）が実行役 gpt-6-astra（premium）を下回る',
    };
    const r = await WorkflowOrchestrator.getInstance().advanceWorkflow(7, 'ja');
    expect(executeAgentWithFallback).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(r).toMatchObject({
      success: true,
      skipped: true,
      role: 'verifier',
      status: 'in_progress',
    });
    expect(r.held).toContain('gpt-6.1-sol');
    expect(guardBudgetBeforeDispatch.mock.calls[0]?.[0]).toEqual({
      taskId: 7,
      role: 'verifier',
      modelId: 'gpt-6.1-sol',
      modelSource: 'routed',
      source: 'orchestrator',
    });
  });

  it('starts the agent once when the guard passes', async () => {
    guardResult = { proceed: true };
    await WorkflowOrchestrator.getInstance().advanceWorkflow(7, 'ja');
    expect(guardBudgetBeforeDispatch).toHaveBeenCalledTimes(1);
    expect(executeAgentWithFallback).toHaveBeenCalledTimes(1);
  });
});
