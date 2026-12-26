/**
 * child-workspace-parents.sqlite.test
 *
 * Rows the shared client creates with no workspace in context take their
 * parent's workspace, so a signed-in request can see them. Real SQLite.
 */
import { afterAll, describe, expect, it, mock } from 'bun:test';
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

const workDir = mkdtempSync(join(tmpdir(), 'child-ws-parents-'));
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
const { createChildWorkspaceExtension } = await import('./child-workspace-extension');
const { resolvePrismaClientCtor } = await import('../../config/prisma-client-resolver');

// No extensions: seeds parent rows exactly as written.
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

let seq = 0;
const next = () => `n${++seq}`;

const task = async (workspaceId: number | null = 1) =>
  (await plain.task.create({ data: { title: next(), workspaceId } })).id;
const theme = async (workspaceId = 1) =>
  (await plain.theme.create({ data: { name: next(), workspaceId } })).id;
const experiment = async () =>
  (await plain.experiment.create({ data: { title: next(), workspaceId: 1 } })).id;

/** A ws1 execution under an otherwise unowned session and config. */
async function execution(): Promise<number> {
  const config = await plain.developerModeConfig.create({ data: { taskId: await task() } });
  const session = await plain.agentSession.create({ data: { configId: config.id } });
  const row = await plain.agentExecution.create({
    data: { sessionId: session.id, command: 'c', workspaceId: 1 },
  });
  return row.id;
}

const knowledge = () => ({
  sourceType: 'user_learning',
  title: next(),
  content: 'c',
  contentHash: next(),
});

describe('scenarios', () => {
  it('1: ActivityLog takes its task workspace', async () => {
    const row = await prisma.activityLog.create({ data: { action: 'a', taskId: await task() } });
    expect(row.workspaceId).toBe(1);
  });

  it('2: KnowledgeEntry without a task takes its theme workspace', async () => {
    const row = await prisma.knowledgeEntry.create({
      data: { ...knowledge(), themeId: await theme() },
    });
    expect(row.workspaceId).toBe(1);
  });

  it('3: 左の親が先', async () => {
    const row = await prisma.knowledgeEntry.create({
      data: { ...knowledge(), taskId: await task(1), themeId: await theme(2) },
    });
    expect(row.workspaceId).toBe(1);
  });

  it('4: taskId の無い ActivityLog は空のまま', async () => {
    const row = await prisma.activityLog.create({ data: { action: 'a' } });
    expect(row.workspaceId).toBeNull();
  });

  it('5: 持ち主の無いタスクの ActivityLog は空のまま', async () => {
    const row = await prisma.activityLog.create({
      data: { action: 'a', taskId: await task(null) },
    });
    expect(row.workspaceId).toBeNull();
  });

  it('6: 文脈の値が優先される', async () => {
    const taskId = await task(1);
    // The await stays inside: a Prisma promise runs lazily and would lose the context.
    const row = await runInWorkspace(
      2,
      async () => await prisma.activityLog.create({ data: { action: 'a', taskId } }),
    );
    expect(row.workspaceId).toBe(2);
  });

  it('7: 明示した値を変えない', async () => {
    const row = await prisma.activityLog.create({
      data: { action: 'a', taskId: await task(1), workspaceId: 2 },
    });
    expect(row.workspaceId).toBe(2);
  });

  it('7: 明示した null を変えない', async () => {
    const row = await prisma.activityLog.create({
      data: { action: 'a', taskId: await task(1), workspaceId: null },
    });
    expect(row.workspaceId).toBeNull();
  });

  it('3: 左の親が読めなければ右の親で代用せず空のまま保存する', async () => {
    const reads: string[] = [];
    const extension = createChildWorkspaceExtension({
      task: {
        findFirst: async () => {
          reads.push('task');
          throw new Error('database is locked');
        },
      },
      theme: {
        findFirst: async () => {
          reads.push('theme');
          return { workspaceId: 2 };
        },
      },
    });
    let saved: unknown;
    await extension.query.$allModels.$allOperations({
      model: 'KnowledgeEntry',
      operation: 'create',
      args: { data: { taskId: 1, themeId: 2 } },
      query: async (args) => (saved = args),
    });
    expect(saved).toEqual({ data: { taskId: 1, themeId: 2 } });
    expect(reads).toEqual(['task']);
  });

  it('9: createMany の全行に入る', async () => {
    const taskIds = [await task(), await task(), await task()];
    await prisma.activityLog.createMany({
      data: taskIds.map((taskId) => ({ action: 'many', taskId })),
    });
    const rows = await plain.activityLog.findMany({ where: { taskId: { in: taskIds } } });
    expect(rows.map((r) => r.workspaceId)).toEqual([1, 1, 1]);
  });

  it('10: EpisodeMemory takes its experiment workspace', async () => {
    const row = await prisma.episodeMemory.create({
      data: { experimentId: await experiment(), phase: 'learn', content: 'c' },
    });
    expect(row.workspaceId).toBe(1);
  });

  it('11: Theme takes its category workspace', async () => {
    const category = await plain.category.create({ data: { name: next(), workspaceId: 1 } });
    const row = await prisma.theme.create({ data: { name: next(), categoryId: category.id } });
    expect(row.workspaceId).toBe(1);
  });
});

/** One create per kind, with the first parent of the kind in ws1. */
const KINDS: Array<[string, () => Promise<{ workspaceId: number | null }>]> = [
  [
    'AgentExecutionLog',
    async () =>
      prisma.agentExecutionLog.create({
        data: { executionId: await execution(), logChunk: 'x', sequenceNumber: 0 },
      }),
  ],
  [
    'ActivityLog',
    async () => prisma.activityLog.create({ data: { action: 'a', taskId: await task() } }),
  ],
  [
    'KnowledgeEntry',
    async () => prisma.knowledgeEntry.create({ data: { ...knowledge(), taskId: await task() } }),
  ],
  [
    'AssistantAction',
    async () =>
      prisma.assistantAction.create({
        data: { capabilityId: 'c', status: 'done', taskId: await task() },
      }),
  ],
  [
    'UserBehavior',
    async () =>
      prisma.userBehavior.create({ data: { actionType: 'task_created', taskId: await task() } }),
  ],
  [
    'WorkflowLearningRecord',
    async () =>
      prisma.workflowLearningRecord.create({
        data: { taskId: await task(), workflowMode: 'standard' },
      }),
  ],
  [
    'AgentDecisionTrace',
    async () =>
      prisma.agentDecisionTrace.create({
        data: {
          taskId: await task(),
          nodeKey: next(),
          kind: 'api_call',
          summary: 's',
          adoptedId: 'a',
          adoptedReason: 'r',
        },
      }),
  ],
  [
    'TaskPattern',
    async () =>
      prisma.taskPattern.create({
        data: { taskTitle: next(), priority: 'medium', themeId: await theme() },
      }),
  ],
  [
    'GatePrecisionCase',
    async () =>
      prisma.gatePrecisionCase.create({
        data: {
          taskId: await task(),
          gate: 'verify_repair',
          reason: 'r',
          verdict: 'resolved_by_human',
          dedupKey: next(),
        },
      }),
  ],
  [
    'WorkflowQueueItem',
    async () => prisma.workflowQueueItem.create({ data: { taskId: await task() } }),
  ],
  [
    'JuryReviewRun',
    async () =>
      prisma.juryReviewRun.create({
        data: { taskId: await task(), source: 's', ownerId: 'o' },
      }),
  ],
  [
    'DecisionLog',
    async () =>
      prisma.decisionLog.create({
        data: { taskId: await task(), decision: 'd', context: 'c', predictedOutcome: 'p' },
      }),
  ],
  [
    'Experiment',
    async () => prisma.experiment.create({ data: { title: next(), taskId: await task() } }),
  ],
  [
    'EpisodeMemory',
    async () =>
      prisma.episodeMemory.create({
        data: { experimentId: await experiment(), phase: 'plan', content: 'c' },
      }),
  ],
  [
    'TaskDependency',
    async () =>
      prisma.taskDependency.create({
        data: { taskId: await task(), dependsOnTaskId: await task() },
      }),
  ],
  [
    'GitHubPullRequest',
    async () => {
      const integration = await plain.gitHubIntegration.create({
        data: { repositoryUrl: next(), repositoryName: 'r', ownerName: 'o', workspaceId: 1 },
      });
      return prisma.gitHubPullRequest.create({
        data: {
          integrationId: integration.id,
          linkedTaskId: await task(),
          prNumber: 1,
          title: 't',
          state: 'open',
          headBranch: 'h',
          baseBranch: 'b',
          authorLogin: 'a',
          url: 'u',
          lastSyncedAt: new Date(),
        },
      });
    },
  ],
  [
    'UserBehaviorSummary',
    async () =>
      prisma.userBehaviorSummary.create({
        data: {
          periodType: 'daily',
          periodStart: new Date(),
          periodEnd: new Date(),
          themeId: await theme(),
        },
      }),
  ],
  [
    'Note',
    async () =>
      prisma.note.create({ data: { id: next(), title: 't', sourceTaskId: await task() } }),
  ],
  [
    'CopilotMessage',
    async () =>
      prisma.copilotMessage.create({
        data: { taskId: await task(), role: 'user', content: 'c' },
      }),
  ],
  [
    'RequirementReviewRetryRequest',
    async () =>
      prisma.requirementReviewRetryRequest.create({
        data: { taskId: await task(), requestId: next() },
      }),
  ],
  [
    'Theme',
    async () => {
      const category = await plain.category.create({ data: { name: next(), workspaceId: 1 } });
      return prisma.theme.create({ data: { name: next(), categoryId: category.id } });
    },
  ],
];

describe('every kind takes the workspace of its first parent', () => {
  it('covers 21 kinds', () => {
    expect(new Set(KINDS.map(([kind]) => kind)).size).toBe(21);
  });

  it.each(KINDS)('%s', async (_kind, create) => {
    expect((await create()).workspaceId).toBe(1);
  });
});
