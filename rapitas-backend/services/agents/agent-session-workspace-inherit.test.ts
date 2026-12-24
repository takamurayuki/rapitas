/**
 * agent-session-workspace-inherit.test
 *
 * Sessions made by the shared client and execution rows made on an unextended
 * client (the worker's) both take the owning workspace. Real SQLite.
 */
import { afterAll, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Database } from 'bun:sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';
import type { OrchestratorContext } from './orchestrator/types';
import type { BaseAgent } from './base-agent';
import type { AgentConfigInput } from './agent-factory';

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  child: () => logger,
};
mock.module('../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '',
}));
mock.module('./execution-file-logger', () => ({
  ExecutionFileLogger: class {
    logExecutionStart() {}
    logError() {}
    logWarn() {}
    logInfo() {}
    logExecutionEnd() {}
    async flush() {}
  },
}));

// Only the process and git edges are faked; executeSetup and executeTask run for real.
mock.module('./agent-worker-manager', () => ({
  AgentWorkerManager: {
    getInstance: () => ({ createWorktree: async () => '/fake/worktree' }),
  },
}));
mock.module('./orchestrator/git-operations/worktree/worktree-guard', () => ({
  ensureNotPrimaryWorkTree: async () => {},
}));
mock.module('../../utils/common/branch-name-generator', () => ({
  generateBranchName: async () => 'feature/t1-test',
}));
mock.module('./agent-factory', () => ({
  agentFactory: {
    createAgent: () => ({
      id: 'fake-agent',
      execute: async () => ({ success: true, output: 'done', executionTimeMs: 1 }),
    }),
    removeAgent: async () => true,
  },
}));
mock.module('./orchestrator/task-agent-config', () => ({
  resolveAgentConfig: async () => ({
    agentConfig: { type: 'claude-code', name: 'a' },
    resolvedAgentConfigId: undefined,
  }),
}));
mock.module('./orchestrator/execution-helpers', () => ({
  createLogChunkManager: () => ({ cleanup: async () => {} }),
  setupQuestionDetectedHandler: () => {},
  setupOutputHandler: () => {},
  saveExecutionResult: async () => {},
  emitResultEvent: () => {},
  handleExecutionError: async () => {},
}));
mock.module('./orchestrator/fallback-decision', () => ({
  checkNeedsFallback: async () => ({ needsFallback: false, errorBlob: '' }),
}));
mock.module('./orchestrator/task-executor-completion', () => ({
  mergeFallbackSegmentTime: (result: unknown) => result,
  handleExecutionSuccess: () => {},
  autoCompleteTaskDurable: async () => {},
}));
mock.module('../memory/rag/context-builder', () => ({ buildTaskRAGContext: async () => '' }));
mock.module('./cli-availability', () => ({ getAgentCliContext: async () => '' }));

const workDir = mkdtempSync(join(tmpdir(), 'session-ws-inherit-'));
const dbPath = join(workDir, 'test.db');
const schema = new Database(dbPath);
// The init SQL references tables before creating them.
schema.exec('PRAGMA foreign_keys = OFF;');
schema.exec('PRAGMA journal_mode = WAL;');
schema.exec(SQLITE_INIT_SQL);
schema.close();

const previousUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath.split(sep).join('/')}`;

const { prisma } = await import('../../config/database');
const { runInWorkspace } = await import('../tenancy/workspace-context');
const { resolvePrismaClientCtor } = await import('../../config/prisma-client-resolver');
const { createExecutionResources, releaseExecutionResources } =
  await import('./orchestrator/task-executor-setup');
const { executeTask } = await import('./orchestrator/task-executor');
const { executeSetup } = await import('../../routes/agents/execution/shared/execute-setup');

// The worker's client: no extensions.
const PrismaClient = resolvePrismaClientCtor();
const plain = new PrismaClient();

for (const id of [1, 2]) {
  await prisma.workspace.create({ data: { id, name: `ws${id}`, slug: `ws${id}` } });
}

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

/** A task in `workspaceId` with its developer-mode config (itself left unowned). */
async function seedConfig(workspaceId: number | null) {
  const task = await plain.task.create({ data: { title: 't', workspaceId } });
  const config = await plain.developerModeConfig.create({ data: { taskId: task.id } });
  return { taskId: task.id, configId: config.id };
}

/** Run createExecutionResources on `client` and return the stored row's workspace. */
async function executionWorkspace(
  client: unknown,
  taskId: number,
  sessionId: number,
): Promise<number | null> {
  const ctx = {
    prisma: client,
    activeExecutions: new Map(),
    activeAgents: new Map(),
  } as unknown as OrchestratorContext;
  const agentId = `agent-${sessionId}`;
  const { execution } = await createExecutionResources(
    ctx,
    { id: agentId } as unknown as BaseAgent,
    { type: 'claude-code', name: 'a' } as unknown as AgentConfigInput,
    undefined,
    { id: taskId, title: 't' },
    { taskId, sessionId },
  );
  await releaseExecutionResources(ctx, { executionId: execution.id, agentIds: [agentId] });
  const row = await plain.agentExecution.findFirstOrThrow({ where: { id: execution.id } });
  return row.workspaceId;
}

describe('sessions and executions inherit the owning workspace', () => {
  it('shared client session and worker execution take the task workspace', async () => {
    const { taskId, configId } = await seedConfig(1);
    const session = await prisma.agentSession.create({ data: { configId } });
    expect(session.workspaceId).toBe(1);
    expect(await executionWorkspace(plain, taskId, session.id)).toBe(1);
  });

  it('executeSetup then executeTask on the worker client stamp both rows', async () => {
    const { taskId } = await seedConfig(1);
    const { session } = await executeSetup({
      taskIdNum: taskId,
      taskTitle: 't',
      existingConfig: null,
      workDir: '/fake/repo',
    });
    const stored = await plain.agentSession.findFirstOrThrow({ where: { id: session.id } });
    expect(stored.workspaceId).toBe(1);

    const ctx = {
      prisma: plain,
      activeExecutions: new Map(),
      activeAgents: new Map(),
      isShuttingDown: false,
      emitEvent: () => {},
    } as unknown as OrchestratorContext;
    await executeTask(ctx, { id: taskId, title: 't' }, { taskId, sessionId: session.id });
    const row = await plain.agentExecution.findFirstOrThrow({ where: { sessionId: session.id } });
    expect(row.workspaceId).toBe(1);
  });

  it('shared client execution takes the session workspace', async () => {
    const { configId } = await seedConfig(1);
    const session = await plain.agentSession.create({ data: { configId, workspaceId: 2 } });
    const execution = await prisma.agentExecution.create({
      data: { sessionId: session.id, command: 'c' },
    });
    expect(execution.workspaceId).toBe(2);
  });

  it('execution copies the session workspace', async () => {
    const { taskId, configId } = await seedConfig(1);
    const session = await plain.agentSession.create({ data: { configId, workspaceId: 2 } });
    expect(await executionWorkspace(plain, taskId, session.id)).toBe(2);
  });

  it('execution falls back to the task workspace', async () => {
    const { taskId, configId } = await seedConfig(1);
    const session = await plain.agentSession.create({ data: { configId } });
    expect(await executionWorkspace(plain, taskId, session.id)).toBe(1);
  });

  it('workspace-less task stays null', async () => {
    const { taskId, configId } = await seedConfig(null);
    const session = await prisma.agentSession.create({ data: { configId } });
    expect(session.workspaceId).toBeNull();
    expect(await executionWorkspace(plain, taskId, session.id)).toBeNull();
  });

  it('a signed-in execution keeps the request workspace', async () => {
    const { taskId, configId } = await seedConfig(1);
    const session = await plain.agentSession.create({ data: { configId, workspaceId: 1 } });
    const workspaceId = await runInWorkspace(2, () =>
      executionWorkspace(prisma, taskId, session.id),
    );
    expect(workspaceId).toBe(2);
  });

  it('failed lookup still creates the row', async () => {
    const { taskId, configId } = await seedConfig(1);
    const session = await plain.agentSession.create({ data: { configId } });
    const broken = {
      agentExecution: plain.agentExecution,
      agentSession: {
        findFirst: async () => {
          throw new Error('boom');
        },
      },
    };
    expect(await executionWorkspace(broken, taskId, session.id)).toBeNull();
  });
});
