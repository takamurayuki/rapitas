/**
 * execute-route.budget-guard テスト
 *
 * タスク1588（受入条件3）: 手動実行も、モデルを選んだ直後に予算ガードを通す。予算
 * による格下げで検証役が実装役の格を下回るとガードが止め、409 を返し、エージェン
 * トを起動せず、セッションを failed にする。ガードが通せば起動する。
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';

const noop = () => {};
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }),
}));
let tagged = true;
let explicitModel: string | null = null;
const task = {
  id: 1470,
  title: 'mode test',
  description: 'd',
  status: 'todo',
  // Past draft so the intake gate is skipped; scored so complexity analysis is skipped.
  workflowStatus: 'research_done',
  complexityScore: 40,
  workflowModeOverride: null,
  themeId: null,
  startedAt: null,
  developerModeConfig: null,
  theme: { isDevelopment: true, workingDirectory: '/repo', defaultBranch: 'develop' },
};
mock.module('../../../../config/database', () => ({
  prisma: {
    task: {
      findUnique: async () => task,
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
    },
    agentExecutionConfig: { updateMany: async () => ({ count: 0 }) },
    // Fails with the tag so the base route (which wrote the mode directly) is exercised too.
    agentSession: {
      update: async () => {
        if (!tagged) throw new Error('db down');
        return {};
      },
      findUnique: async () => null,
    },
    userSettings: { findFirst: async () => null },
    // Reached only when the run is launched (instruction build, auto-approve).
    workflowFile: { findFirst: async () => null },
    workflowRoleConfig: { findMany: async () => [] },
    aIAgentConfig: { findUnique: async () => null },
  },
}));
const executeTask = mock(async () => ({ success: true }));
mock.module('../../../../services/agents/agent-worker-manager', () => ({
  AgentWorkerManager: { getInstance: () => ({ executeTask }) },
}));
mock.module('../../../../services/workflow/workflow-disabled', () => ({
  resolveEffectiveWorkflowDisabled: async () => false,
}));
mock.module('../shared/manual-execution-settlement', () => ({
  prepareManualExecution: async (_id: number, _owner: unknown, fn: () => Promise<unknown>) => fn(),
  // Releases the lock the way the real settlement does once a launched run ends,
  // so each test starts unlocked.
  settleManualExecution: async (_run: unknown, o: { taskId: number; owner: symbol }) => {
    const { releaseTaskExecutionLock } = await import('../shared/execution-lock');
    releaseTaskExecutionLock(o.taskId, o.owner);
  },
}));
mock.module('../shared/execute-setup', () => ({
  needsDisabledFastForward: () => false,
  executeSetup: async () => ({
    developerModeConfig: { id: 1 },
    session: { id: 77 },
    worktreePath: '/repo/.worktrees/t1470',
  }),
}));
mock.module('../../../../services/workflow/role-resolver', () => ({
  resolveAgentForTask: async () => ({
    role: 'verifier',
    agentConfigId: null,
    modelId: explicitModel,
    shouldAutoSelectModel: explicitModel === null,
  }),
}));
const tagSessionWorkflowRole = mock(async (_sessionId: number, _role: string) => tagged);
mock.module('../shared/session-mode', () => ({
  tagSessionWorkflowRole,
  readSessionMode: async () => undefined,
}));
const updateSessionStatusWithRetry = mock(async (..._args: unknown[]) => undefined);
mock.module('../shared/session-helpers', () => ({ updateSessionStatusWithRetry }));

const routeModelForRole = mock(async (_o: Record<string, unknown>) => ({
  modelId: 'gpt-6.1-sol',
  details: { capTier: 'economy' },
}));
mock.module('../../../../services/workflow/role-route-inputs', () => ({ routeModelForRole }));
let guardResult: Record<string, unknown> = { proceed: true };
const guardBudgetBeforeDispatch = mock(async (_p: Record<string, unknown>) => guardResult);
mock.module('../../../../services/workflow/budget-dispatch-guard', () => ({
  guardBudgetBeforeDispatch,
  BUDGET_VERIFIER_TIER_HOLD: 'budget_verifier_tier_hold',
  BUDGET_VERIFIER_TIER_HELD_CAUSE: 'budget_verifier_tier_held',
}));

const { executeRoute } = await import('./execute-route');
const { isTaskExecutionLocked } = await import('../shared/execution-lock');

const post = () =>
  new Elysia().use(executeRoute).handle(
    new Request('http://localhost/tasks/1470/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }),
  );

beforeEach(() => {
  explicitModel = null;
  guardResult = { proceed: true };
  executeTask.mockClear();
  guardBudgetBeforeDispatch.mockClear();
  updateSessionStatusWithRetry.mockClear();
});

test('ガードが止めたら 409 を返し、エージェントを起動せず、セッションを failed にする', async () => {
  guardResult = {
    proceed: false,
    reason: 'budget_verifier_tier_hold',
    detail: 'verifier のモデル gpt-6.1-sol（standard）が実行役 gpt-6-astra（premium）を下回る',
  };
  const res = await post();
  expect(res.status).toBe(409);
  const json = (await res.json()) as { code?: string; error?: string };
  expect(json.code).toBe('BUDGET_VERIFIER_TIER_HOLD');
  expect(json.error).toContain('gpt-6.1-sol');
  expect(executeTask).not.toHaveBeenCalled();
  expect(updateSessionStatusWithRetry).toHaveBeenCalledWith(77, 'failed', '[API]', 1);
  expect(isTaskExecutionLocked(1470)).toBe(false);
  expect(guardBudgetBeforeDispatch.mock.calls[0]?.[0]).toEqual({
    taskId: 1470,
    role: 'verifier',
    modelId: 'gpt-6.1-sol',
    modelSource: 'routed',
    source: 'manual',
  });
});

test('ガードが通せば起動する', async () => {
  const res = await post();
  expect(res.status).toBe(200);
  expect(guardBudgetBeforeDispatch).toHaveBeenCalledTimes(1);
  expect(executeTask).toHaveBeenCalledTimes(1);
});

test('明示モデルは explicit としてガードに渡す（格下げされないため止めない前提）', async () => {
  explicitModel = 'claude-opus-5-5';
  await post();
  expect(guardBudgetBeforeDispatch.mock.calls[0]?.[0]).toMatchObject({
    modelId: 'claude-opus-5-5',
    modelSource: 'explicit',
    source: 'manual',
  });
});
