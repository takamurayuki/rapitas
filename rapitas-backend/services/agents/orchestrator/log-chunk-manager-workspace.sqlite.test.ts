/**
 * log-chunk-manager-workspace.sqlite.test
 *
 * Execution log rows written on the agent worker's unextended client take the
 * execution's workspace. Real SQLite.
 */
import { afterAll, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Database } from 'bun:sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';
import type { OrchestratorContext } from './types';
import type { BaseAgent } from '../base-agent';
import type { AgentConfigInput } from '../agent-factory';
import type { OutputHandlerContext } from './execution-helpers-types';

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  child: () => logger,
};
mock.module('../../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '',
}));
mock.module('../execution-file-logger', () => ({
  ExecutionFileLogger: class {
    logExecutionStart() {}
    logOutput() {}
    logError() {}
    logWarn() {}
    logInfo() {}
    logExecutionEnd() {}
    async flush() {}
  },
}));
mock.module('../../workflow/plan-deviation/operation-store', () => ({
  DEFAULT_MAX_OPERATION_LINES: 5000,
  getDeviationDataDir: () => '',
  createOperationStore: () => ({ recordToolUse: () => 1 }),
  getOperationStore: () => ({ recordToolUse: () => 1 }),
}));
mock.module('../../workflow/execution-turn-profile', () => ({
  getTurnProfileStore: () => ({ recordToolCall: () => {}, readToolCalls: () => null }),
  createTurnProfileStore: () => ({ recordToolCall: () => {}, readToolCalls: () => null }),
  toToolCallRecord: () => ({ tool: '', at: '' }),
  buildExecutionTurnProfile: () => ({}),
  summarizeTurnProfiles: () => ({}),
}));

const workDir = mkdtempSync(join(tmpdir(), 'log-chunk-ws-'));
const dbPath = join(workDir, 'test.db');
const schema = new Database(dbPath);
// The init SQL references tables before creating them.
schema.exec('PRAGMA foreign_keys = OFF;');
schema.exec('PRAGMA journal_mode = WAL;');
schema.exec(SQLITE_INIT_SQL);
schema.close();

const previousUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath.split(sep).join('/')}`;

const { prisma } = await import('../../../config/database');
const { resolvePrismaClientCtor } = await import('../../../config/prisma-client-resolver');
const { createExecutionResources, releaseExecutionResources } =
  await import('./task-executor-setup');
const { createLogChunkManager } = await import('./log-chunk-manager');
const { setupOutputHandler } = await import('./execution-handlers');
const { notifyToolResult } = await import('../tool-usage-log');

// The worker's client: no extensions.
const PrismaClient = resolvePrismaClientCtor();
const plain = new PrismaClient();

await prisma.workspace.create({ data: { id: 1, name: 'ws1', slug: 'ws1' } });

afterAll(async () => {
  await plain.$disconnect();
  await prisma.$disconnect();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Windows can keep the engine's file handle a moment longer; the OS temp dir is disposable.
  }
});

/** A ws1 task with an unowned config and a ws1 session. */
async function seedSession() {
  const task = await plain.task.create({ data: { title: 't', workspaceId: 1 } });
  const config = await plain.developerModeConfig.create({ data: { taskId: task.id } });
  const session = await plain.agentSession.create({
    data: { configId: config.id, workspaceId: 1 },
  });
  return { taskId: task.id, sessionId: session.id };
}

async function seedExecution() {
  const seeded = await seedSession();
  const execution = await plain.agentExecution.create({
    data: { sessionId: seeded.sessionId, command: 'c', workspaceId: 1 },
  });
  return { ...seeded, executionId: execution.id };
}

const rowsOf = (executionId: number) =>
  plain.agentExecutionLog.findMany({
    where: { executionId },
    orderBy: { sequenceNumber: 'asc' },
  });

describe('worker execution log rows take the execution workspace', () => {
  it('worker のログ3件に実行の持ち主が入る', async () => {
    const { taskId, sessionId } = await seedSession();
    const ctx = {
      prisma: plain,
      activeExecutions: new Map(),
      activeAgents: new Map(),
    } as unknown as OrchestratorContext;
    const { execution, logManager } = await createExecutionResources(
      ctx,
      { id: 'agent-log' } as unknown as BaseAgent,
      { type: 'claude-code', name: 'a' } as unknown as AgentConfigInput,
      undefined,
      { id: taskId, title: 't' },
      { taskId, sessionId },
    );
    for (const chunk of ['a', 'b', 'c']) logManager.addChunk(chunk, false);
    await logManager.cleanup();
    await releaseExecutionResources(ctx, { executionId: execution.id, agentIds: ['agent-log'] });

    const rows = await rowsOf(execution.id);
    expect(rows.map((r) => r.workspaceId)).toEqual([1, 1, 1]);
  });

  it('worker の tool_usage の行に持ち主が入る', async () => {
    const { taskId, sessionId, executionId } = await seedExecution();
    const logManager = createLogChunkManager({
      prisma: plain,
      executionId,
      initialSequenceNumber: 0,
    });
    const agent = {
      setToolUseHandler: () => {},
      setOutputHandler: () => {},
    } as unknown as BaseAgent;
    const ctx = {
      prisma: plain,
      executionId,
      sessionId,
      taskId,
      state: { status: 'running', output: '' },
      agentInfo: {},
      fileLogger: { logOutput: () => {} },
      emitEvent: () => {},
    } as unknown as OutputHandlerContext;
    setupOutputHandler(agent, ctx, logManager);
    notifyToolResult(agent, 'Read', 10);
    await logManager.cleanup();

    const rows = await rowsOf(executionId);
    expect(rows.map((r) => [r.logType, r.workspaceId])).toEqual([['tool_usage', 1]]);
  });

  it('持ち主の読み取りに失敗しても保存し、次の書き込みで読み直す', async () => {
    const { executionId } = await seedExecution();
    let failures = 1;
    const flaky = {
      agentExecutionLog: plain.agentExecutionLog,
      agentExecution: {
        findFirst: async (args: Parameters<typeof plain.agentExecution.findFirst>[0]) => {
          if (failures-- > 0) throw new Error('database is locked');
          return plain.agentExecution.findFirst(args);
        },
      },
    };
    const logManager = createLogChunkManager({
      prisma: flaky as never,
      executionId,
      initialSequenceNumber: 0,
    });
    logManager.addChunk('first', false);
    await logManager.flushLogChunks();
    logManager.addChunk('second', false);
    await logManager.cleanup();

    const rows = await rowsOf(executionId);
    expect(rows.map((r) => [r.sequenceNumber, r.workspaceId])).toEqual([
      [0, null],
      [1, 1],
    ]);
  });
});

/** The worker's client, with the first owner reads and batch writes failing. */
function faultyClient(faults: { reads: number; writes: number }) {
  const calls = { reads: 0, writes: 0 };
  const client = {
    agentExecution: {
      findFirst: async (args: Parameters<typeof plain.agentExecution.findFirst>[0]) => {
        if (calls.reads++ < faults.reads) throw new Error('database is locked');
        return plain.agentExecution.findFirst(args);
      },
    },
    agentExecutionLog: {
      createMany: async (args: Parameters<typeof plain.agentExecutionLog.createMany>[0]) => {
        if (calls.writes++ < faults.writes) throw new Error('Socket timeout');
        return plain.agentExecutionLog.createMany(args);
      },
    },
  };
  return { client: client as never, calls };
}

const RESENDS = [
  { name: '1件の書き込みが失敗して同じ行を再送する', first: ['a'], later: [], reads: 0 },
  {
    name: '3件の createMany が失敗して全件を再送する',
    first: ['a', 'b', 'c'],
    later: [],
    reads: 0,
  },
  {
    name: '失敗後に増えたチャンクを失敗分と合わせて再送する',
    first: ['a', 'b'],
    later: ['c', 'd'],
    reads: 0,
  },
  { name: '持ち主の読み取りと書き込みがともに失敗する', first: ['a', 'b'], later: [], reads: 1 },
];

describe('a failed batch is sent again with its owner and numbers', () => {
  it.each(RESENDS)('$name', async ({ first, later, reads }) => {
    const { executionId } = await seedExecution();
    const { client, calls } = faultyClient({ reads, writes: 1 });
    const logManager = createLogChunkManager({
      prisma: client,
      executionId,
      initialSequenceNumber: 5,
    });
    for (const chunk of first) logManager.addChunk(chunk, false);
    await logManager.flushLogChunks();
    expect(await rowsOf(executionId)).toEqual([]);
    for (const chunk of later) logManager.addChunk(chunk, false);
    await logManager.cleanup();

    const rows = await rowsOf(executionId);
    expect(rows.map((r) => [r.sequenceNumber, r.logChunk, r.workspaceId])).toEqual(
      [...first, ...later].map((chunk, i) => [5 + i, chunk, 1]),
    );
    expect(calls.writes).toBe(2);
    // A successful read is cached across the resend; a failed one is read again.
    expect(calls.reads).toBe(reads + 1);
  });

  it('取得済みの持ち主を使って、後の失敗したバッチを再送する', async () => {
    const { executionId } = await seedExecution();
    const faults = { reads: 0, writes: 0 };
    const { client, calls } = faultyClient(faults);
    const logManager = createLogChunkManager({
      prisma: client,
      executionId,
      initialSequenceNumber: 0,
    });
    logManager.addChunk('a', false);
    await logManager.flushLogChunks();
    faults.writes = 2;
    logManager.addChunk('b', false);
    await logManager.flushLogChunks();
    expect(await rowsOf(executionId)).toHaveLength(1);
    await logManager.cleanup();

    const rows = await rowsOf(executionId);
    expect(rows.map((r) => [r.sequenceNumber, r.logChunk, r.workspaceId])).toEqual([
      [0, 'a', 1],
      [1, 'b', 1],
    ]);
    expect(calls).toEqual({ reads: 1, writes: 3 });
  });
});
