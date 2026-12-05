/**
 * task-executor 取り残し行テスト
 *
 * 2026-12-04 の形の再現: `running` への更新が失敗した実行行が `pending` のまま残り、
 * 再起動の判定が `running-executions` で終わらなくなった。行の件数をそのまま
 * decideBoundaryRestart に渡して、再起動待ちが終われるかを表で固定する。
 */
import { describe, test, expect, beforeEach, mock } from 'bun:test';
import type { OrchestratorContext, ExecutionOptions } from './types';
import type { AgentTask } from '../base-agent';
import { decideBoundaryRestart } from '../../scheduling/auto-restart-merged-code/boundary-policy';

const successResult = { success: true, output: 'done', waitingForInput: false };
let executeImpl: () => Promise<unknown> = async () => successResult;
mock.module('../agent-factory', () => ({
  agentFactory: {
    createAgent: () => ({ id: 'agent-1', execute: () => executeImpl() }),
    removeAgent: async () => true,
  },
  AgentFactory: { getInstance: () => ({}) },
}));
mock.module('./execution-heartbeat', () => ({
  startExecutionHeartbeat: () => {},
  stopExecutionHeartbeat: () => {},
  HEARTBEAT_INTERVAL_MS: 15_000,
  LEASE_STALE_MS: 90_000,
}));
mock.module('../../memory', () => ({ memoryTaskQueue: { enqueue: async () => {} } }));
mock.module('../../memory/timeline', () => ({ appendEvent: async () => {} }));
mock.module('../../memory/rag/context-builder', () => ({ buildTaskRAGContext: async () => '' }));
mock.module('../cli-availability', () => ({ getAgentCliContext: async () => '' }));
mock.module('../../observability/decision-trace/execution-linker', () => ({
  linkPendingDecisions: async () => {},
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
mock.module('../session-resume-detector', () => ({
  SESSION_FAILURE_RE: /session/i,
  isSessionResumeFailure: () => false,
}));
let logManagerImpl: () => unknown = () => ({ cleanup: async () => {} });
mock.module('./execution-helpers', () => ({
  createLogChunkManager: () => logManagerImpl(),
  setupQuestionDetectedHandler: () => {},
  setupOutputHandler: () => {},
  saveExecutionResult: async () => {
    row.status = 'completed';
  },
  emitResultEvent: () => {},
  handleExecutionError: async () => {},
}));
mock.module('../execution-file-logger', () => ({
  ExecutionFileLogger: class {
    logExecutionStart() {}
    logError() {}
    logWarn() {}
    logInfo() {}
    logExecutionEnd() {}
    async flush() {}
  },
}));

const { executeTask } = await import('./task-executor');
const { flushUnfinishedSettlements } = await import('./unfinished-execution-settlement');

const TASK: AgentTask = { id: 1, title: 'task', description: 'desc' };
const OPTS: ExecutionOptions = { taskId: 1, sessionId: 1, autoCompleteTask: false };

interface Row {
  id: number;
  status: string;
  heartbeatAt: Date | null;
  errorMessage?: string;
}
let row: Row;
/** Number of settlement writes that fail before one succeeds. */
let failingSettlements = 0;
let startUpdate: () => void = () => {
  throw new Error('Socket timeout');
};

interface SettleArgs {
  where: {
    id: number;
    status: { in: string[] };
    OR: [{ heartbeatAt: null }, { heartbeatAt: { lte: Date } }];
  };
  data: Partial<Row>;
}

function makeCtx(): OrchestratorContext {
  return {
    prisma: {
      aIAgentConfig: { findFirst: async () => null, findUnique: async () => null },
      agentExecution: {
        create: async () => ({ id: row.id }),
        update: async () => startUpdate(),
        updateMany: async ({ where, data }: SettleArgs) => {
          if (failingSettlements > 0) {
            failingSettlements -= 1;
            throw new Error('Socket timeout');
          }
          const cutoff = where.OR[1].heartbeatAt.lte;
          const matches =
            where.id === row.id &&
            where.status.in.includes(row.status) &&
            (row.heartbeatAt === null || row.heartbeatAt <= cutoff);
          if (matches) Object.assign(row, data);
          return { count: matches ? 1 : 0 };
        },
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

/** The restart decision as it sees this one row (the 19:06 shape: nothing else is active). */
function restartDecision(activeExecutions = 0) {
  return decideBoundaryRestart({
    aheadCount: 8,
    isShuttingDown: false,
    activeExecutions,
    runningExecutions: ['running', 'pending'].includes(row.status) ? 1 : 0,
    queueDepth: 0,
    auxChildren: 0,
    isMerging: false,
    msSinceLastRestart: null,
    minRestartIntervalMs: 0,
    msSinceLastUiActivity: null,
    uiQuietMs: 0,
    deferCount: 0,
    maxDeferrals: 0,
    mergeHeldMs: 0,
    mergeHoldMaxMs: 0,
    uiHoldOpen: false,
  });
}

beforeEach(() => {
  row = { id: 10259, status: 'pending', heartbeatAt: new Date(Date.now() - 1000) };
  failingSettlements = 0;
  executeImpl = async () => successResult;
  logManagerImpl = () => ({ cleanup: async () => {} });
  startUpdate = () => {
    throw new Error('Socket timeout');
  };
});

describe('executeTask() — 実行されなかった行は再起動待ちを止めない', () => {
  test('running への更新が失敗 → 行は failed になり、再起動の判定は restart', async () => {
    await expect(executeTask(makeCtx(), TASK, OPTS)).rejects.toThrow('Socket timeout');

    expect(row.status).toBe('failed');
    expect(row.errorMessage).toBe('Socket timeout');
    expect(restartDecision().action).toBe('restart');
  });

  test('行を作った直後の準備が失敗 → 行は failed になる', async () => {
    logManagerImpl = () => {
      throw new Error('log manager boom');
    };

    await expect(executeTask(makeCtx(), TASK, OPTS)).rejects.toThrow('log manager boom');

    expect(row.status).toBe('failed');
  });

  test('終了の書き込みも失敗 → 再試行で failed になる', async () => {
    failingSettlements = 2;

    await expect(executeTask(makeCtx(), TASK, OPTS)).rejects.toThrow('Socket timeout');
    expect(restartDecision().reason).toBe('running-executions');

    await flushUnfinishedSettlements();
    expect(row.status).toBe('failed');
    expect(restartDecision().action).toBe('restart');
  });

  test('再試行の前に再開された行（新しい heartbeat）は書き換えない', async () => {
    failingSettlements = 1;
    await expect(executeTask(makeCtx(), TASK, OPTS)).rejects.toThrow('Socket timeout');

    row.status = 'running';
    row.heartbeatAt = new Date(Date.now() + 60_000);
    await flushUnfinishedSettlements();

    expect(row.status).toBe('running');
  });

  test.each(['completed', 'cancelled', 'interrupted', 'waiting_for_input'])(
    '再試行の前に %s になった行は書き換えない',
    async (status) => {
      failingSettlements = 1;
      await expect(executeTask(makeCtx(), TASK, OPTS)).rejects.toThrow('Socket timeout');

      row.status = status;
      await flushUnfinishedSettlements();

      expect(row.status).toBe(status);
    },
  );

  test('実際に動いている実行は running のままで、再起動の判定は wait', async () => {
    let finish: (value: unknown) => void = () => {};
    const started = new Promise<void>((resolve) => {
      executeImpl = () => {
        resolve();
        return new Promise((done) => (finish = done));
      };
    });
    startUpdate = () => {
      row.status = 'running';
    };

    const run = executeTask(makeCtx(), TASK, OPTS);
    await started;
    expect(restartDecision()).toMatchObject({ action: 'wait', reason: 'running-executions' });
    finish(successResult);
    await run;
    expect(row.status).toBe('completed');
  });

  test('シャットダウンによる中断は、起動時の回収に任せて pending のまま', async () => {
    const ctx = makeCtx();
    logManagerImpl = () => {
      (ctx as { isShuttingDown: boolean }).isShuttingDown = true;
      return { cleanup: async () => {} };
    };

    await expect(executeTask(ctx, TASK, OPTS)).rejects.toThrow('Server is shutting down');

    expect(row.status).toBe('pending');
  });
});
