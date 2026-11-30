/**
 * workflow-service.test-support
 *
 * Module mocks and shared setup for workflow-service.test.ts.
 * Holds no test cases; the test file must import production modules only through here.
 */
import { mock } from 'bun:test';

// --- mocks ---
export const mockPrisma = {
  task: {
    findUnique: mock(() => Promise.resolve(null)),
    update: mock(() => Promise.resolve({})),
  },
  workflowRoleConfig: {
    findFirst: mock(() => Promise.resolve(null)),
  },
  developerModeConfig: {
    findUnique: mock(() => Promise.resolve(null)),
    create: mock(() => Promise.resolve({ id: 1, taskId: 1, isEnabled: true })),
  },
  agentSession: {
    create: mock(() => Promise.resolve({ id: 1 })),
    update: mock(() => Promise.resolve({})),
  },
  agentExecution: {
    create: mock(() => Promise.resolve({ id: 1 })),
    update: mock(() => Promise.resolve({})),
  },
  systemPrompt: {
    findFirst: mock(() => Promise.resolve(null)),
  },
  // NOTE: Added — workflow-orchestrator.ts:342 resolves aIAgentConfig when no role config exists.
  aIAgentConfig: {
    findUnique: mock(() => Promise.resolve(null)),
    findFirst: mock(() => Promise.resolve(null)),
  },
  // NOTE (task 865): workflow-orchestrator-agent-prep.ts reads plan.md via
  // readWorkflowFile (workflow-file-utils.ts), which calls prisma.workflowFile
  // directly — undefined here would throw synchronously before its own .catch().
  workflowFile: {
    findUnique: mock(() => Promise.resolve(null)),
  },
  taskDependency: {
    findMany: mock(() => Promise.resolve([])),
  },
};

mock.module('../../config', () => ({
  prisma: mockPrisma,
  createLogger: () => ({
    info: () => {},
    error: () => {},
    warn: () => {},
    debug: () => {},
  }),
}));
// NOTE: Modules such as task-dependencies.ts and task-execution-lock.ts import
// '../../config/database' directly, bypassing the '../../config' mock. The real
// client took over 5s to reject an unreachable DB, so the first advanceWorkflow
// case timed out while still holding task 1's lock and the later cases got
// skipped: true.
mock.module('../../config/database', () => ({
  prisma: mockPrisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    error: () => {},
    warn: () => {},
    debug: () => {},
  }),
}));
mock.module('../../utils/mojibake-detector', () => ({
  sanitizeMarkdownContent: (content: string) => ({
    content,
    wasFixed: false,
    issues: [],
  }),
}));

// AgentOrchestrator mock
mock.module('../../services/agents/agent-orchestrator', () => ({
  AgentOrchestrator: {
    getInstance: () => ({
      executeTask: mock(() =>
        Promise.resolve({ success: true, output: 'Done', errorMessage: null }),
      ),
    }),
  },
}));

// NOTE (task 865): resolveTaskWithThemeAndCategory (task-resolver.ts) imports
// prisma directly from '../../config/database', bypassing the '../../config'
// barrel mock above — its real implementation was reaching a real, unreachable
// Postgres on EVERY advanceWorkflow call (runPreflight calls it first), taking
// ~5s to reject and always resolving to null (task not found), regardless of
// what mockPrisma.task.findUnique was set to (6 fail). Delegate the one
// function preflight actually calls back through mockPrisma.task.findUnique so
// each test's existing setup takes effect as originally intended. Full export
// mirror required by mock.module.
mock.module('../../services/task/task-resolver', () => ({
  resolveTaskWithThemeAndCategory: mock((taskId: number) =>
    mockPrisma.task.findUnique({ where: { id: taskId } }).catch(() => null),
  ),
  resolveTaskWithTheme: mock(() => Promise.resolve(null)),
  resolveTaskForExecution: mock(() => Promise.resolve(null)),
  resolveTaskWorkingDirectory: mock(() => Promise.resolve(null)),
  resolveTaskWorkflowState: mock(() => Promise.resolve(null)),
  resolveTaskTitle: mock(() => Promise.resolve(null)),
  resolveTaskThemeId: mock(() => Promise.resolve(null)),
  resolveTaskForComplexityAnalysis: mock(() => Promise.resolve(null)),
  resolveTaskSubtaskInfo: mock(() => Promise.resolve(null)),
  resolveTaskForPlanApproval: mock(() => Promise.resolve(null)),
  resolveTaskForAutoMerge: mock(() => Promise.resolve(null)),
  taskRowConfirmedAbsent: mock(() => Promise.resolve(false)),
  resolvePreferredBaseBranch: mock(() => Promise.resolve(null)),
  resolveTaskForLearning: mock(() => Promise.resolve(null)),
}));

// NOTE (task 865): getModeSettings (workflow-mode-config.ts) also imports
// prisma directly from '../../config/database' and hits the same unreachable
// DB. buildTransitions/DEFAULT_MODE_SETTINGS are pure, so capture the REAL
// ones (imported before the mock replaces the module) and only stub the
// DB-backed lookup — this keeps the transition table identical to production.
// Full export mirror required by mock.module.
const realModeConfig = await import('../../services/workflow/workflow-mode-config');
mock.module('../../services/workflow/workflow-mode-config', () => ({
  DEFAULT_MODE_SETTINGS: realModeConfig.DEFAULT_MODE_SETTINGS,
  getModeSettings: mock((mode: 'lightweight' | 'standard' | 'comprehensive') =>
    Promise.resolve(realModeConfig.DEFAULT_MODE_SETTINGS[mode]),
  ),
  getAllModeSettings: mock(() => Promise.resolve(realModeConfig.DEFAULT_MODE_SETTINGS)),
  buildTransitions: realModeConfig.buildTransitions,
  buildRoleByStatus: realModeConfig.buildRoleByStatus,
  invalidateModeConfigCache: mock(() => {}),
  selectModeByComplexity: mock(() => Promise.resolve('standard')),
  pickModeForScore: realModeConfig.pickModeForScore,
  MODE_TIER: realModeConfig.MODE_TIER,
  higherMode: realModeConfig.higherMode,
  applyProvisionalBias: realModeConfig.applyProvisionalBias,
  selectProvisionalMode: mock(() => Promise.resolve('standard')),
  updateModeSettings: mock((mode: 'lightweight' | 'standard' | 'comprehensive') =>
    Promise.resolve(realModeConfig.DEFAULT_MODE_SETTINGS[mode]),
  ),
  recommendModeFromSettings: realModeConfig.recommendModeFromSettings,
}));

// NOTE (task 865): when WorkflowRoleConfig has no agent assigned,
// workflow-orchestrator-agent-prep.ts falls back to recommendAgentForRole
// (role-recommender.ts) then getDefaultAgent (agent-config/defaults.ts) — both
// hit the real DB. Fixed to null so the "ロール設定がない場合" test exercises
// its intended branch: no assigned/recommended/default agent → the
// "エージェントが割り当てられていません" error.
mock.module('../../services/workflow/role-recommender', () => ({
  recommendAgentForRole: mock(() => Promise.resolve(null)),
}));
mock.module('../../services/agent-config/defaults', () => ({
  getDefaultAgent: mock(() => Promise.resolve(null)),
}));

// NOTE (task 865): runPreflight calls resolveEffectiveWorkflowDisabled
// (workflow-disabled.ts) right after the task lookup — it also imports prisma
// directly from '../../config/database' (userSettings.findFirst / task
// lookup), silently catching DB errors with no log line, which is why this
// hang had no diagnostic output. Mock it to the real fail-open default (false).
mock.module('../../services/workflow/workflow-disabled', () => ({
  resolveEffectiveWorkflowDisabled: mock(() => Promise.resolve(false)),
}));

mock.module('../../routes/ai/system-prompts/default-prompts', () => ({
  DEFAULT_SYSTEM_PROMPTS: [
    {
      key: 'workflow_role_researcher',
      name: 'Researcher',
      description: 'test',
      category: 'workflow',
      content: 'FALLBACK_CONTENT',
    },
  ],
}));

// NOTE: The intake gate reads the real DB and can call the auxiliary AI for
// draft tasks. ensureIntakeReady is its only runtime export.
export const intakeReadyMock = mock((_taskId: number) => Promise.resolve({ status: 'ready' }));
mock.module('../../services/intake/intake-gate', () => ({
  ensureIntakeReady: intakeReadyMock,
}));

export const { WorkflowOrchestrator, resolveSystemPromptContent } =
  await import('../../services/workflow/workflow-orchestrator');
export const { acquireTaskExecutionLock, releaseTaskExecutionLock } =
  await import('../../services/agents/task-execution-lock');

/** Reset every mockPrisma method, which also drops its default implementation. */
export function resetAllMocks() {
  for (const model of Object.values(mockPrisma)) {
    if (typeof model === 'object' && model !== null) {
      for (const method of Object.values(model)) {
        if (typeof method === 'function' && 'mockReset' in method) {
          (method as ReturnType<typeof mock>).mockReset();
        }
      }
    }
  }
}
