/**
 * default-workspace-stamp.sqlite.test
 *
 * A row created with no workspace in context, and no parent to take one from,
 * goes to the workspace marked as default. Real SQLite.
 */
import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Database } from 'bun:sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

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

// The run-resource entry point would otherwise write execution log files.
mock.module('../agents/execution-file-logger', () => ({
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

// The output handler would otherwise write plan-deviation and turn-profile files.
mock.module('../workflow/plan-deviation/operation-store', () => ({
  DEFAULT_MAX_OPERATION_LINES: 5000,
  getDeviationDataDir: () => '',
  createOperationStore: () => ({ recordToolUse: () => 1 }),
  getOperationStore: () => ({ recordToolUse: () => 1 }),
}));
mock.module('../workflow/execution-turn-profile', () => ({
  getTurnProfileStore: () => ({ recordToolCall: () => {}, readToolCalls: () => null }),
  createTurnProfileStore: () => ({ recordToolCall: () => {}, readToolCalls: () => null }),
  toToolCallRecord: () => ({ tool: '', at: '' }),
  buildExecutionTurnProfile: () => ({}),
  summarizeTurnProfiles: () => ({}),
}));

const workDir = mkdtempSync(join(tmpdir(), 'default-ws-stamp-'));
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
const { runInWorkspace } = await import('./workspace-context');
const { createChildWorkspaceExtension, readExecutionWorkspace } =
  await import('./child-workspace-extension');
const { createExecutionResources, releaseExecutionResources } =
  await import('../agents/orchestrator/task-executor-setup');
const { createLogChunkManager } = await import('../agents/orchestrator/log-chunk-manager');
const { setupOutputHandler } = await import('../agents/orchestrator/execution-handlers');
const { notifyToolResult } = await import('../agents/tool-usage-log');
const { resolvePrismaClientCtor } = await import('../../config/prisma-client-resolver');

// No extensions: the worker's client, and seeds rows exactly as written.
const PrismaClient = resolvePrismaClientCtor();
const plain = new PrismaClient();

for (const id of [1, 2, 3]) {
  await plain.workspace.create({ data: { id, name: `ws${id}`, slug: `ws${id}` } });
}

/** Put the default mark on exactly one workspace, or on none. */
async function mark(id: number | null): Promise<void> {
  await plain.workspace.updateMany({ data: { isDefault: false } });
  if (id !== null) await plain.workspace.update({ where: { id }, data: { isDefault: true } });
}

beforeEach(() => mark(1));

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

let seq = 0;
const next = () => `n${++seq}`;

const notification = () => ({ type: 't', title: next(), message: 'm' });
const task = async (workspaceId: number | null) =>
  (await plain.task.create({ data: { title: next(), workspaceId } })).id;
const node = async () =>
  (await plain.knowledgeGraphNode.create({ data: { label: next(), nodeType: 'concept' } })).id;

/** An execution whose whole chain has no owner. */
async function unownedExecution() {
  const config = await plain.developerModeConfig.create({
    data: { taskId: await task(null) },
  });
  const session = await plain.agentSession.create({ data: { configId: config.id } });
  const execution = await plain.agentExecution.create({
    data: { sessionId: session.id, command: 'c' },
  });
  return { sessionId: session.id, executionId: execution.id };
}

describe('scenarios', () => {
  it('1: 文脈なしの Notification は印の持ち主', async () => {
    const row = await prisma.notification.create({ data: notification() });
    expect(row.workspaceId).toBe(1);
  });

  it('2: 印が無ければ Notification は空のままで Workspace は増えない', async () => {
    await mark(null);
    const before = await plain.workspace.count();
    const row = await prisma.notification.create({ data: notification() });
    expect(row.workspaceId).toBeNull();
    expect(await plain.workspace.count()).toBe(before);
  });

  it('3: 文脈の値が優先される', async () => {
    // The await stays inside: a Prisma promise runs lazily and would lose the context.
    const row = await runInWorkspace(
      2,
      async () => await prisma.notification.create({ data: notification() }),
    );
    expect(row.workspaceId).toBe(2);
  });

  it('4: 明示した値を変えない', async () => {
    const row = await prisma.timelineEvent.create({
      data: { eventType: 'e', workspaceId: 3 },
    });
    expect(row.workspaceId).toBe(3);
  });

  it('5: taskId の無い ActivityLog は印の持ち主', async () => {
    const row = await prisma.activityLog.create({ data: { action: 'a' } });
    expect(row.workspaceId).toBe(1);
  });

  it('6: 親の持ち主が印より先', async () => {
    const row = await prisma.activityLog.create({
      data: { action: 'a', taskId: await task(2) },
    });
    expect(row.workspaceId).toBe(2);
  });
});

/** One create per parentless kind. */
const KINDS: Array<[string, () => Promise<{ workspaceId: number | null }>]> = [
  ['TimelineEvent', async () => await prisma.timelineEvent.create({ data: { eventType: 'e' } })],
  ['Notification', async () => await prisma.notification.create({ data: notification() })],
  [
    'MemoryTaskQueue',
    async () => await prisma.memoryTaskQueue.create({ data: { taskType: 'embed' } }),
  ],
  [
    'LearningPattern',
    async () =>
      await prisma.learningPattern.create({
        data: { patternType: 'optimization', category: 'bug_fix', description: 'd' },
      }),
  ],
  [
    'ConsolidationRun',
    async () => await prisma.consolidationRun.create({ data: { runDate: new Date() } }),
  ],
  [
    'KnowledgeGraphNode',
    async () =>
      await prisma.knowledgeGraphNode.create({ data: { label: next(), nodeType: 'concept' } }),
  ],
  [
    'KnowledgeGraphEdge',
    async () => {
      const [fromNodeId, toNodeId] = [await node(), await node()];
      return await prisma.knowledgeGraphEdge.create({
        data: { fromNodeId, toNodeId, edgeType: 'related' },
      });
    },
  ],
  ['Category', async () => await prisma.category.create({ data: { name: next() } })],
];

describe('every parentless kind takes the default workspace', () => {
  it('covers 8 kinds', () => {
    expect(new Set(KINDS.map(([kind]) => kind)).size).toBe(8);
  });

  it.each(KINDS)('印の持ち主が入る: %s', async (_kind, create) => {
    expect((await create()).workspaceId).toBe(1);
  });
});

describe('boundaries', () => {
  it('明示した null は印で上書きしない', async () => {
    const row = await prisma.notification.create({
      data: { ...notification(), workspaceId: null },
    });
    expect(row.workspaceId).toBeNull();
  });

  it('createMany の全行に印の持ち主が入る', async () => {
    const titles = [next(), next(), next()];
    await prisma.notification.createMany({
      data: titles.map((title) => ({ type: 't', title, message: 'm' })),
    });
    const rows = await plain.notification.findMany({ where: { title: { in: titles } } });
    expect(rows.map((r) => r.workspaceId)).toEqual([1, 1, 1]);
  });

  it('upsert の作成にも印の持ち主が入る', async () => {
    const [fromNodeId, toNodeId] = [await node(), await node()];
    const row = await prisma.knowledgeGraphEdge.upsert({
      where: { fromNodeId_toNodeId_edgeType: { fromNodeId, toNodeId, edgeType: 'causes' } },
      create: { fromNodeId, toNodeId, edgeType: 'causes' },
      update: {},
    });
    expect(row.workspaceId).toBe(1);
  });

  it('対話トランザクション内の作成にも印が入る', async () => {
    const row = await prisma.$transaction((tx) => tx.notification.create({ data: notification() }));
    expect(row.workspaceId).toBe(1);
  });

  it('印が複数あれば id の小さい方', async () => {
    await plain.workspace.updateMany({ where: { id: { in: [2, 3] } }, data: { isDefault: true } });
    await plain.workspace.update({ where: { id: 1 }, data: { isDefault: false } });
    const row = await prisma.notification.create({ data: notification() });
    expect(row.workspaceId).toBe(2);
  });

  it('印が読めなければ空のまま保存し、実行の読み取りは null', async () => {
    const broken = {
      workspace: {
        findFirst: async () => {
          throw new Error('database is locked');
        },
      },
      agentExecution: { findFirst: async () => ({ workspaceId: null }) },
    };
    let saved: unknown;
    await createChildWorkspaceExtension(broken).query.$allModels.$allOperations({
      model: 'Notification',
      operation: 'create',
      args: { data: { title: 't' } },
      query: async (args) => (saved = args),
    });
    expect(saved).toEqual({ data: { title: 't' } });
    expect(await readExecutionWorkspace(broken, 1)).toBeNull();
  });
});

describe('worker reads on the unextended client', () => {
  it('持ち主の無いセッションの読み取りは印を返す', async () => {
    const { sessionId } = await unownedExecution();
    const taskId = await task(null);
    const ctx = {
      prisma: plain,
      activeExecutions: new Map(),
      activeAgents: new Map(),
    } as unknown as Parameters<typeof createExecutionResources>[0];
    const { execution, logManager } = await createExecutionResources(
      ctx,
      { id: 'agent-default' } as unknown as Parameters<typeof createExecutionResources>[1],
      { type: 'claude-code', name: 'a' } as unknown as Parameters<
        typeof createExecutionResources
      >[2],
      undefined,
      { id: taskId, title: 't' },
      { taskId, sessionId },
    );
    await logManager.cleanup();
    await releaseExecutionResources(ctx, {
      executionId: execution.id,
      agentIds: ['agent-default'],
    });
    const row = await plain.agentExecution.findUniqueOrThrow({ where: { id: execution.id } });
    expect(row.workspaceId).toBe(1);
  });

  it('持ち主の無い実行の読み取りは印を返す', async () => {
    const { executionId } = await unownedExecution();
    expect(await readExecutionWorkspace(plain, executionId)).toEqual({ workspaceId: 1 });
  });

  it('持ち主の無い実行のログに印の持ち主が入る', async () => {
    const { executionId } = await unownedExecution();
    const logManager = createLogChunkManager({
      prisma: plain,
      executionId,
      initialSequenceNumber: 0,
    });
    logManager.addChunk('a', false);
    await logManager.cleanup();
    const rows = await plain.agentExecutionLog.findMany({ where: { executionId } });
    expect(rows.map((r) => r.workspaceId)).toEqual([1]);
  });

  it.each([
    { name: '印は ws1', marked: 1, owner: 1 },
    { name: '印が無い', marked: null, owner: null },
  ])('持ち主の無い実行の tool_usage の行: $name', async ({ marked, owner }) => {
    await mark(marked);
    const { sessionId, executionId } = await unownedExecution();
    const logManager = createLogChunkManager({
      prisma: plain,
      executionId,
      initialSequenceNumber: 0,
    });
    const agent = { setToolUseHandler: () => {}, setOutputHandler: () => {} };
    const ctx = {
      prisma: plain,
      executionId,
      sessionId,
      taskId: await task(null),
      state: { status: 'running', output: '' },
      agentInfo: {},
      fileLogger: { logOutput: () => {} },
      emitEvent: () => {},
    };
    setupOutputHandler(
      agent as unknown as Parameters<typeof setupOutputHandler>[0],
      ctx as unknown as Parameters<typeof setupOutputHandler>[1],
      logManager,
    );
    notifyToolResult(agent, 'Read', 10);
    await logManager.cleanup();
    const rows = await plain.agentExecutionLog.findMany({ where: { executionId } });
    expect(rows.map((r) => [r.logType, r.workspaceId])).toEqual([['tool_usage', owner]]);
  });
});
