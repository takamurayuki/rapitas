/**
 * code-change-record test harness
 *
 * Real SQLite database, real git repositories and the production call order for
 * one run segment. Imported only by code-change-record.sqlite.test.ts.
 */
import { mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';
import type { AgentExecutionResult, BaseAgent } from '../../agents/base-agent';
import type { OutputHandlerContext } from '../../agents/orchestrator/execution-helpers-types';

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const originalDataDir = process.env.RAPITAS_DATA_DIR;
process.env.RAPITAS_DATA_DIR = tempDir('code-change-data-');
const dbPath = join(tempDir('code-change-db-'), 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
export const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
}));
mock.module('../../self-learning/workflow-learning-recorder', () => ({
  recordWorkflowExecution: async () => {},
}));

export const { readCodeChange } = await import('.');
const { attachWorktreeChangeRecording } = await import('../plan-deviation/worktree-changes');
const { createLogChunkManager } = await import('../../agents/orchestrator/log-chunk-manager');
const { saveExecutionResult } = await import('../../agents/orchestrator/execution-persistence');

/** Disconnect the database, restore the environment and drop temp directories. */
export async function disposeHarness() {
  await db.$disconnect();
  if (originalDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = originalDataDir;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

/** Run git in a repository. */
export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd });
/** Write unique content so every call is a change. */
export const write = (cwd: string, name: string) =>
  writeFileSync(join(cwd, name), `${name} ${Math.random()}\n`);

/** A git repository plus the Task → session → execution rows of one run. */
export async function seed(options: { worktree?: boolean } = {}) {
  const repo = tempDir('code-change-repo-');
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'test');
  write(repo, 'kept.ts');
  writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const task = await db.task.create({ data: { title: 't' } });
  const config = await db.developerModeConfig.create({ data: { taskId: task.id } });
  const session = await db.agentSession.create({
    data: {
      configId: config.id,
      mode: 'workflow-implementer',
      worktreePath: options.worktree === false ? null : repo,
    },
  });
  const row = await db.agentExecution.create({
    data: { sessionId: session.id, command: 'execute', status: 'running' },
  });
  return { repo, id: row.id, sessionId: session.id };
}

export type Execution = Awaited<ReturnType<typeof seed>>;
interface SegmentOptions {
  work?: () => void;
  /** Whether the agent result carries `artifacts: []` (default) or none. */
  artifacts?: boolean;
  stopped?: boolean;
  cleanup?: boolean;
  save?: boolean;
  prisma?: unknown;
}

/** One run segment in the production order (a second call is a resume). */
export async function runSegment(execution: Execution, options: SegmentOptions = {}) {
  const { id, sessionId } = execution;
  const before = await db.agentExecution.findUniqueOrThrow({ where: { id } });
  const lastLog = await db.agentExecutionLog.findFirst({
    where: { executionId: id },
    orderBy: { sequenceNumber: 'desc' },
  });
  await db.agentExecution.update({ where: { id }, data: { status: 'running' } });
  const state = { status: options.stopped ? 'cancelled' : 'running', output: '' };
  const logManager = createLogChunkManager({
    prisma: db as never,
    executionId: id,
    initialSequenceNumber: lastLog ? lastLog.sequenceNumber + 1 : 0,
  });
  const agent = {
    execute: async (): Promise<AgentExecutionResult> => {
      options.work?.();
      logManager.addChunk('ran\n', false);
      return { success: true, output: 'ran' };
    },
  } as unknown as BaseAgent;
  const ctx = { prisma: options.prisma ?? db, executionId: id, sessionId, state };
  attachWorktreeChangeRecording(agent, ctx as unknown as OutputHandlerContext, logManager);
  const result = await agent.execute({ id: 1, title: 't' });
  if (options.save !== false) {
    const saved = {
      ...result,
      executionTimeMs: options.stopped ? undefined : 10,
      ...(options.artifacts === false || options.stopped ? {} : { artifacts: [] }),
    };
    const noop = new Proxy({}, { get: () => () => {} }) as never;
    await saveExecutionResult(db as never, id, sessionId, state as never, saved, noop, before);
  }
  if (options.cleanup !== false) await logManager.cleanup();
  // A "crashed" segment keeps its logs but never runs the cleanup handlers.
  else await logManager.flushLogChunks();
}

/** Classify the execution row as it is now. */
export const read = async ({ id }: Execution) =>
  readCodeChange(await db.agentExecution.findUniqueOrThrow({ where: { id } }));

/** Prisma whose agentExecution calls can be intercepted (the recorder only). */
export const intercept = (agentExecution: Record<string, unknown>) => ({
  agentSession: db.agentSession,
  agentExecutionLog: db.agentExecutionLog,
  agentExecution: {
    findUnique: (args: never) => db.agentExecution.findUnique(args),
    updateMany: (args: never) => db.agentExecution.updateMany(args),
    ...agentExecution,
  },
});
