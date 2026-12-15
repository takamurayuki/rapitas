/**
 * workflow-api-executor-fixtures
 *
 * Module mocks, the run() driver and resetMocks() shared by the
 * workflow-api-executor test files.
 */
import { mock } from 'bun:test';
import type { RoleTransition } from '../../services/workflow/workflow-types';

export const mockSessionCreate = mock(() => Promise.resolve({ id: 1 }));
export const mockSessionUpdate = mock(() => Promise.resolve({}));
export const mockSessionFindFirst = mock(() =>
  Promise.resolve<{ worktreePath: string | null; branchName: string | null } | null>(null),
);
export const mockExecutionCreate = mock(() => Promise.resolve({ id: 10 }));
export const mockExecutionUpdate = mock(() => Promise.resolve({}));
export const mockTaskUpdate = mock(() => Promise.resolve({}));
// Read back after a verify.md save to report the task's real state.
export const mockTaskFindUnique = mock(() =>
  Promise.resolve<{ workflowStatus: string; status?: string; haltReason?: string | null }>({
    workflowStatus: 'in_progress',
  }),
);

mock.module('../../config', () => ({
  prisma: {
    agentSession: {
      create: mockSessionCreate,
      update: mockSessionUpdate,
      findFirst: mockSessionFindFirst,
    },
    agentExecution: { create: mockExecutionCreate, update: mockExecutionUpdate },
    task: { update: mockTaskUpdate, findUnique: mockTaskFindUnique },
    // The entry-point check reads the plan after an implementer run (task 1902).
    workflowFile: { findUnique: () => Promise.resolve(null) },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
  getDbProvider: () => 'postgresql',
  getInsensitiveMode: () => 'default',
  getProjectRoot: () => '/tmp/rapitas-test',
}));

export const noopLog = {
  info: mock(() => {}),
  warn: mock(() => {}),
  error: mock(() => {}),
  debug: mock(() => {}),
};
mock.module('../../config/logger', () => ({
  createLogger: () => noopLog,
}));

export const mockWriteWorkflowFile = mock(
  async (_taskId: number, _type: string, content: string) => content,
);
export const mockExtractMarkdown = mock((output: string, _fileType: string) => output);
mock.module('../../services/workflow/workflow-file-utils', () => ({
  writeWorkflowFile: mockWriteWorkflowFile,
  extractMarkdownFromOutput: mockExtractMarkdown,
  resolveWorkflowDir: mock(() =>
    Promise.resolve({ dir: '/tmp/wf/1', taskId: 1, categoryId: 0, themeId: 1 }),
  ),
  deleteWorkflowDir: mock(() => Promise.resolve(true)),
  readWorkflowFile: mock(() => Promise.resolve(null)),
  archiveWorkflowFile: mock(() => Promise.resolve(false)),
  cleanupRootWorkflowFiles: mock(() => Promise.resolve()),
  looksLikeAgentLog: mock(() => false),
  sliceFromReportHeading: mock((text: string) => text),
}));

export const mockCallAnthropicAPI = mock(() => Promise.resolve('anthropic output'));
export const mockCallOpenAIAPI = mock(() => Promise.resolve('openai output'));
export const mockDecryptApiKey = mock((encrypted: string) => Promise.resolve(encrypted));
mock.module('../../services/workflow/workflow-api-callers', () => ({
  callAnthropicAPI: mockCallAnthropicAPI,
  callOpenAIAPI: mockCallOpenAIAPI,
  decryptApiKey: mockDecryptApiKey,
}));

export const mockResolveTaskWithTheme = mock(() =>
  Promise.resolve<{ theme: { workingDirectory: string | null } } | null>(null),
);
mock.module('../../services/task/task-resolver', () => ({
  resolveTaskWithTheme: mockResolveTaskWithTheme,
  resolvePreferredBaseBranch: () => Promise.resolve(null),
}));

export const mockAssessComplexity = mock(() => ({
  level: 'high' as const,
  score: 80,
  reasons: [] as string[],
  canUseLocalLLM: false,
}));
mock.module('../../services/local-llm/complexity-assessor', () => ({
  assessComplexity: mockAssessComplexity,
}));

export const mockSendAIMessage = mock(() =>
  Promise.resolve({ content: 'local llm output', tokensUsed: 0 }),
);
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: mockSendAIMessage,
}));

/** The shared save pipeline verify.md goes through (task 1689). */
export const mockHandleSaveFile = mock(
  async (_ctx: {
    params: { taskId: string; fileType: string };
    body: unknown;
    set: { status: number };
    assertOwnership?: () => void;
  }): Promise<Record<string, unknown>> => ({ success: true, workflowStatus: 'verify_done' }),
);
mock.module('../../services/workflow/verify-save-port', () => ({
  getVerifyFileSaver: () => mockHandleSaveFile,
  registerVerifyFileSaver: () => {},
}));

// NOTE: The guard hits the real DB module (config/database) which this test
// does not mock — without this the dynamic import issues a real prisma query
// and the test hangs until timeout.
export const mockCriticRejectedSince = mock(() => Promise.resolve(false));
mock.module('../../services/workflow/phase-critic/critic-rejection-guard', () => ({
  criticRejectedSince: mockCriticRejectedSince,
}));

const { executeAPIAgent } = await import('../../services/workflow/workflow-api-executor');

export const baseTask = { title: 'Test task', description: 'A description' };
export const baseAgentConfig = {
  id: 1,
  agentType: 'anthropic-api',
  name: 'Test Agent',
  modelId: null as string | null,
  apiKeyEncrypted: null as string | null,
  endpoint: null as string | null,
};

export function makeTransition(overrides: Partial<RoleTransition> = {}): RoleTransition {
  return { role: 'researcher', outputFile: 'research', nextStatus: 'research_done', ...overrides };
}

export const mockAdvanceWorkflow = mock(() =>
  Promise.resolve({ success: true, role: 'verifier' as const, status: 'verify_done' as const }),
);
export const mockGetOrCreateDevConfig = mock(() => Promise.resolve({ id: 1 }));

/** Restores every mock to its passing default. */
export function resetMocks() {
  mockSessionCreate.mockReset();
  mockSessionCreate.mockResolvedValue({ id: 1 });
  mockSessionUpdate.mockReset();
  mockSessionUpdate.mockResolvedValue({});
  mockExecutionCreate.mockReset();
  mockExecutionCreate.mockResolvedValue({ id: 10 });
  mockExecutionUpdate.mockReset();
  mockExecutionUpdate.mockResolvedValue({});
  mockTaskUpdate.mockReset();
  mockTaskUpdate.mockResolvedValue({});
  mockTaskFindUnique.mockReset();
  mockTaskFindUnique.mockResolvedValue({ workflowStatus: 'in_progress' });
  mockWriteWorkflowFile.mockReset();
  mockWriteWorkflowFile.mockImplementation(
    async (_taskId: number, _type: string, content: string) => content,
  );
  mockExtractMarkdown.mockReset();
  mockExtractMarkdown.mockImplementation((output: string) => output);
  mockCallAnthropicAPI.mockReset();
  mockCallAnthropicAPI.mockResolvedValue('anthropic output');
  mockCallOpenAIAPI.mockReset();
  mockCallOpenAIAPI.mockResolvedValue('openai output');
  mockDecryptApiKey.mockReset();
  mockDecryptApiKey.mockImplementation((encrypted: string) => Promise.resolve(encrypted));
  mockResolveTaskWithTheme.mockReset();
  mockResolveTaskWithTheme.mockResolvedValue(null);
  mockAssessComplexity.mockReset();
  mockAssessComplexity.mockReturnValue({
    level: 'high',
    score: 80,
    reasons: [],
    canUseLocalLLM: false,
  });
  mockSendAIMessage.mockReset();
  mockSendAIMessage.mockResolvedValue({ content: 'local llm output', tokensUsed: 0 });
  mockSessionFindFirst.mockReset();
  mockSessionFindFirst.mockResolvedValue(null);
  mockHandleSaveFile.mockReset();
  mockHandleSaveFile.mockResolvedValue({ success: true, workflowStatus: 'verify_done' });
  mockCriticRejectedSince.mockReset();
  mockCriticRejectedSince.mockResolvedValue(false);
  mockAdvanceWorkflow.mockClear();
  mockGetOrCreateDevConfig.mockClear();
  noopLog.info.mockClear();
  noopLog.error.mockClear();
}

/** Calls executeAPIAgent with the base inputs, overridden per test. */
export async function run(
  overrides: {
    transition?: Partial<RoleTransition>;
    agentConfig?: Partial<typeof baseAgentConfig>;
    context?: string;
    assertOwnership?: () => void;
  } = {},
) {
  return executeAPIAgent(
    1,
    baseTask,
    { ...baseAgentConfig, ...overrides.agentConfig },
    'system prompt',
    overrides.context ?? 'context',
    makeTransition(overrides.transition),
    'ja',
    mockAdvanceWorkflow,
    mockGetOrCreateDevConfig,
    overrides.assertOwnership,
  );
}
