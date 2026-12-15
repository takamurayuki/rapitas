/**
 * task-executor.fresh-session-prompt.test
 *
 * Task 1779: a short resume body only makes sense inside the conversation it
 * resumes. Every path that starts a new session (rejected --resume, resume id
 * not applied, fallback to another agent) must receive the full body.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const executed: string[] = [];
const results: Array<Record<string, unknown>> = [];
const createAgent = mock(() => ({
  id: `agent-${executed.length}`,
  execute: async (task: { description: string }) => {
    executed.push(task.description);
    return results.shift() ?? { success: true, output: 'ok' };
  },
}));
mock.module('../agent-factory', () => ({
  agentFactory: { createAgent, removeAgent: mock(async () => true) },
}));
mock.module('../../memory', () => ({ memoryTaskQueue: { add: mock(async () => {}) } }));
mock.module('../../memory/timeline', () => ({ appendEvent: mock(async () => {}) }));
mock.module('../../memory/rag/context-builder', () => ({
  buildTaskRAGContext: mock(async () => 'RAG_APPENDIX'),
}));
mock.module('../cli-availability', () => ({ getAgentCliContext: async () => '' }));
mock.module('../../../utils/llm-call-context', () => ({
  withLlmCallScope: async (fn: () => Promise<unknown>) => fn(),
  getLlmCallCount: () => 0,
}));
const stub = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ logger: stub, createLogger: () => stub }));
mock.module('./execution-helpers', () => ({
  createLogChunkManager: () => ({ cleanup: () => {} }),
  setupQuestionDetectedHandler: () => {},
  setupOutputHandler: () => {},
  saveExecutionResult: async () => {},
  emitResultEvent: () => {},
  handleExecutionError: async () => {},
}));
mock.module('../execution-file-logger', () => ({
  ExecutionFileLogger: class {
    logError() {}
    logWarn() {}
    logInfo() {}
    logExecutionStart() {}
    logExecutionEnd() {}
    async flush() {}
  },
}));
mock.module('./execution-heartbeat', () => ({
  startExecutionHeartbeat: () => {},
  stopExecutionHeartbeat: () => {},
}));
mock.module('./task-executor-completion', () => ({
  handleExecutionSuccess: () => {},
  mergeFallbackSegmentTime: (_a: unknown, b: unknown) => b,
  autoCompleteTaskDurable: async () => {},
}));
let needsFallback = false;
mock.module('./fallback-decision', () => ({
  checkNeedsFallback: async () => ({ needsFallback, errorBlob: 'quota' }),
}));
const fallbackTasks: string[] = [];
mock.module('./fallback-executor', () => ({
  executeWithFallbackAgent: async (p: { taskWithAnalysis: { description: string } }) => {
    fallbackTasks.push(p.taskWithAnalysis.description);
    return { result: { success: true, output: 'fb' }, fallbackSucceeded: false };
  },
}));

const { executeTask } = await import('./task-executor');
import type { OrchestratorContext, ExecutionOptions } from './types';

function makeCtx(agentType = 'claude-code'): OrchestratorContext {
  return {
    prisma: {
      aIAgentConfig: {
        findFirst: async () => null,
        findUnique: async () => ({ id: 3, agentType }),
      },
      agentExecution: { create: async () => ({ id: 1 }), update: async () => ({}) },
    },
    activeExecutions: new Map(),
    activeAgents: new Map(),
    isShuttingDown: false,
    emitEvent: () => {},
    buildAgentConfigFromDb: async () => ({ type: agentType, name: 'a' }),
  } as unknown as OrchestratorContext;
}

const run = (options: Partial<ExecutionOptions>, ctx = makeCtx()) =>
  executeTask(
    ctx,
    { id: 1, title: 't', description: 'SHORT_BODY' },
    { taskId: 1, sessionId: 1, ...options },
  );

const SHORT = { resumeSessionId: 'cli-1', freshSessionPrompt: 'FULL_BODY' };

beforeEach(() => {
  executed.length = 0;
  results.length = 0;
  fallbackTasks.length = 0;
  needsFallback = false;
});

describe('freshSessionPrompt', () => {
  test('resuming sends the short body without the first-run appendix', async () => {
    await run(SHORT);
    expect(executed).toEqual(['SHORT_BODY']);
  });

  test('--resume rejected → the fresh session receives the full body', async () => {
    results.push({
      success: false,
      output: '',
      errorMessage: 'No conversation found with session ID: cli-1',
    });
    await run(SHORT);
    expect(executed).toEqual(['SHORT_BODY', 'FULL_BODY\n\nRAG_APPENDIX']);
  });

  test('fallback to another agent receives the full body', async () => {
    needsFallback = true;
    results.push({ success: false, output: '', errorMessage: 'quota' });
    await run(SHORT);
    expect(fallbackTasks).toEqual(['FULL_BODY\n\nRAG_APPENDIX']);
  });

  test('the resume id is not applied (not claude-code) → full body from the start', async () => {
    await run({ ...SHORT, agentConfigId: 3 }, makeCtx('codex'));
    expect(executed).toEqual(['FULL_BODY\n\nRAG_APPENDIX']);
  });

  test('no resume id at all → full body from the start', async () => {
    await run({ freshSessionPrompt: 'FULL_BODY' });
    expect(executed).toEqual(['FULL_BODY\n\nRAG_APPENDIX']);
  });

  test('without freshSessionPrompt the behaviour is unchanged', async () => {
    needsFallback = true;
    results.push({ success: false, output: '', errorMessage: 'quota' });
    await run({ resumeSessionId: 'cli-1' });
    expect(executed).toEqual(['SHORT_BODY\n\nRAG_APPENDIX']);
    expect(fallbackTasks).toEqual(['SHORT_BODY\n\nRAG_APPENDIX']);
  });
});
