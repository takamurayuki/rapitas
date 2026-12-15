/**
 * task-executor 解放テスト
 *
 * executeTask() が実行を登録した後のどの段階で失敗しても、メモリ上の登録・
 * heartbeat・ログの interval・agentFactory の登録を解放することを検証する。
 * 入口は executeTask() のみ（内部の分割先は import しない）。
 */
import { describe, test, expect, beforeEach, mock } from 'bun:test';
import type { OrchestratorContext, ExecutionOptions } from './types';
import type { AgentTask } from '../base-agent';

const successResult = {
  success: true,
  output: 'done',
  artifacts: [],
  commits: [],
  executionTimeMs: 10,
  waitingForInput: false,
};

let nextAgentId = 1;
let executeImpl: () => Promise<unknown> = async () => successResult;
const createAgentMock = mock(() => ({
  id: `agent-${nextAgentId++}`,
  execute: () => executeImpl(),
}));
const removeAgentMock = mock(async (_id: string) => true);
mock.module('../agent-factory', () => ({
  agentFactory: { createAgent: createAgentMock, removeAgent: removeAgentMock },
  AgentFactory: {
    getInstance: () => ({ createAgent: createAgentMock, removeAgent: removeAgentMock }),
  },
}));

const startHeartbeatMock = mock((..._args: unknown[]) => {});
const stopHeartbeatMock = mock((..._args: unknown[]) => {});
mock.module('./execution-heartbeat', () => ({
  startExecutionHeartbeat: startHeartbeatMock,
  stopExecutionHeartbeat: stopHeartbeatMock,
  HEARTBEAT_INTERVAL_MS: 15_000,
  LEASE_STALE_MS: 90_000,
}));

mock.module('../../memory', () => ({
  memoryTaskQueue: { enqueue: mock(async () => {}) },
}));
mock.module('../../memory/timeline', () => ({ appendEvent: mock(async () => {}) }));
mock.module('../../memory/rag/context-builder', () => ({
  buildTaskRAGContext: mock(async () => ''),
}));
mock.module('../cli-availability', () => ({ getAgentCliContext: mock(async () => '') }));
mock.module('../../observability/decision-trace/execution-linker', () => ({
  linkPendingDecisions: mock(async () => {}),
}));
mock.module('../../../utils/llm-call-context', () => ({
  withLlmCallScope: async (fn: () => Promise<unknown>) => fn(),
  getLlmCallCount: () => 0,
}));
mock.module('../../../config/logger', () => {
  const stub = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  return { logger: stub, createLogger: () => stub };
});
mock.module('./fallback-decision', () => ({
  checkNeedsFallback: async () => ({ needsFallback: false, errorBlob: '' }),
}));
let resumeFailed = false;
mock.module('../session-resume-detector', () => ({
  SESSION_FAILURE_RE: /session/i,
  isSessionResumeFailure: () => resumeFailed,
}));

const cleanupMock = mock(async () => {});
const createLogChunkManagerMock = mock(() => ({ cleanup: cleanupMock }));
const setupOutputHandlerMock = mock(() => {});
mock.module('./execution-helpers', () => ({
  createLogChunkManager: createLogChunkManagerMock,
  setupQuestionDetectedHandler: mock(() => {}),
  setupOutputHandler: setupOutputHandlerMock,
  saveExecutionResult: mock(async () => {}),
  emitResultEvent: mock(() => {}),
  handleExecutionError: mock(async () => {}),
}));

const flushMock = mock(async () => {});
mock.module('../execution-file-logger', () => ({
  ExecutionFileLogger: class {
    logExecutionStart() {}
    logError() {}
    logWarn() {}
    logInfo() {}
    logExecutionEnd() {}
    flush() {
      return flushMock();
    }
  },
}));

const { executeTask } = await import('./task-executor');

const TASK: AgentTask = { id: 1, title: 'task', description: 'desc' };
const OPTS: ExecutionOptions = { taskId: 1, sessionId: 1 };

const updateMock = mock(async () => ({}));
const settleMock = mock(async (_args: unknown) => ({ count: 1 }));

function makeCtx(): OrchestratorContext {
  return {
    prisma: {
      aIAgentConfig: { findFirst: async () => null, findUnique: async () => null },
      agentExecution: {
        create: async () => ({ id: 1 }),
        update: updateMock,
        updateMany: settleMock,
      },
      task: { update: async () => ({}) },
    },
    activeExecutions: new Map(),
    activeAgents: new Map(),
    isShuttingDown: false,
    serverStartedAt: new Date(),
    emitEvent: () => {},
    startQuestionTimeout: () => {},
    cancelQuestionTimeout: () => {},
    getQuestionTimeoutInfo: () => null,
  } as unknown as OrchestratorContext;
}

function expectReleased(ctx: OrchestratorContext): void {
  expect(ctx.activeExecutions.size).toBe(0);
  expect(ctx.activeAgents.size).toBe(0);
  expect(stopHeartbeatMock).toHaveBeenCalledWith(1);
}

beforeEach(() => {
  nextAgentId = 1;
  resumeFailed = false;
  executeImpl = async () => successResult;
  for (const m of [
    createAgentMock,
    removeAgentMock,
    startHeartbeatMock,
    stopHeartbeatMock,
    cleanupMock,
    flushMock,
    updateMock,
    settleMock,
  ]) {
    m.mockClear();
  }
  updateMock.mockImplementation(async () => ({}));
  cleanupMock.mockImplementation(async () => {});
  flushMock.mockImplementation(async () => {});
  createLogChunkManagerMock.mockImplementation(() => ({ cleanup: cleanupMock }));
  setupOutputHandlerMock.mockImplementation(() => {});
});

describe('executeTask() — 準備中の失敗でも登録を解放する', () => {
  test('running への update が失敗 → 全て解放し、元の例外で reject する', async () => {
    updateMock.mockImplementation(async () => {
      throw new Error('Socket timeout');
    });
    const ctx = makeCtx();

    await expect(executeTask(ctx, TASK, OPTS)).rejects.toThrow('Socket timeout');

    expectReleased(ctx);
    expect(cleanupMock).toHaveBeenCalledTimes(1);
    expect(flushMock).toHaveBeenCalledTimes(1);
    expect(removeAgentMock).toHaveBeenCalledWith('agent-1');
    expect(updateMock).toHaveBeenCalledTimes(1);
    // The row must not stay `pending`: the restart gate would count it as running.
    expect(settleMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) }),
    );
  });

  test('setupOutputHandler が失敗 → 全て解放する', async () => {
    setupOutputHandlerMock.mockImplementation(() => {
      throw new Error('handler boom');
    });
    const ctx = makeCtx();

    await expect(executeTask(ctx, TASK, OPTS)).rejects.toThrow('handler boom');

    expectReleased(ctx);
    expect(cleanupMock).toHaveBeenCalledTimes(1);
    expect(removeAgentMock).toHaveBeenCalledWith('agent-1');
  });

  test('createLogChunkManager が失敗 → 登録と heartbeat を解放する', async () => {
    createLogChunkManagerMock.mockImplementation(() => {
      throw new Error('log manager boom');
    });
    const ctx = makeCtx();

    await expect(executeTask(ctx, TASK, OPTS)).rejects.toThrow('log manager boom');

    expectReleased(ctx);
    expect(removeAgentMock).toHaveBeenCalledWith('agent-1');
  });

  test('登録後に isShuttingDown になる → heartbeat とログの interval も止める', async () => {
    const ctx = makeCtx();
    createLogChunkManagerMock.mockImplementation(() => {
      (ctx as { isShuttingDown: boolean }).isShuttingDown = true;
      return { cleanup: cleanupMock };
    });

    await expect(executeTask(ctx, TASK, OPTS)).rejects.toThrow('Server is shutting down');

    expectReleased(ctx);
    expect(cleanupMock).toHaveBeenCalledTimes(1);
    expect(flushMock).toHaveBeenCalledTimes(1);
  });

  test('ログ cleanup が reject しても Map は空になり、実行結果は変わらない', async () => {
    cleanupMock.mockImplementation(async () => {
      throw new Error('cleanup boom');
    });
    const ctx = makeCtx();

    const result = await executeTask(ctx, TASK, { ...OPTS, autoCompleteTask: false });

    expect(result.success).toBe(true);
    expectReleased(ctx);
    expect(removeAgentMock).toHaveBeenCalledWith('agent-1');
  });

  test('flush が reject しても元の例外を保ち、Map は空になる', async () => {
    updateMock.mockImplementation(async () => {
      throw new Error('Socket timeout');
    });
    flushMock.mockImplementation(async () => {
      throw new Error('flush boom');
    });
    const ctx = makeCtx();

    await expect(executeTask(ctx, TASK, OPTS)).rejects.toThrow('Socket timeout');

    expectReleased(ctx);
  });

  test('--resume の再試行で作った agent も removeAgent する', async () => {
    resumeFailed = true;
    const ctx = makeCtx();
    (ctx as { buildAgentConfigFromDb: unknown }).buildAgentConfigFromDb = async () => ({});

    await executeTask(ctx, TASK, {
      ...OPTS,
      resumeSessionId: 'sess-1',
      autoCompleteTask: false,
    });

    expect(createAgentMock).toHaveBeenCalledTimes(2);
    expect(removeAgentMock).toHaveBeenCalledWith('agent-2');
    expectReleased(ctx);
  });
});
