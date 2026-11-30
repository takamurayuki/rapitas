/**
 * manual-blocked-write-paths.test
 *
 * Every manual path that sets Task.status to blocked (task update, copilot, MCP, batch) writes
 * exactly one WorkflowTransition with a cause and a reason per call (task 1670).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createBlockingDb } from '../../routes/agents/execution/blocked-write-paths.test-helpers';

const db = createBlockingDb();
const quiet = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
mock.module('../../config/logger', () => ({
  createLogger: () => quiet,
  logger: quiet,
  getBackendLogFilePath: () => '/tmp/b.log',
}));
mock.module('../../config/database', () => ({
  prisma: db.prisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config', () => ({
  prisma: db.prisma,
  ensureDatabaseConnection: () => Promise.resolve(),
  createLogger: () => quiet,
  logger: quiet,
  getDbProvider: () => 'sqlite',
  getInsensitiveMode: () => undefined,
  getProjectRoot: () => process.cwd(),
}));
mock.module('./task-update-effects', () => ({
  applyTaskUpdateEffects: () => Promise.resolve({ id: 1 }),
  recalcParentActualHours: () => Promise.resolve(),
}));
const cacheCleared: string[] = [];
mock.module('../core/cache-service', () => ({
  cacheService: {
    get: () => Promise.resolve(null),
    set: () => Promise.resolve(),
    delete: (key: string) => Promise.resolve(void cacheCleared.push(key)),
    clear: (key: string) => Promise.resolve(void cacheCleared.push(key)),
    getStats: () => ({}),
  },
  CacheKeys: {
    task: (id: string) => `task:${id}`,
    taskList: () => 'tasks:list',
    statistics: (k: string) => `stats:${k}`,
    TTL: { SHORT: 1, MEDIUM: 2, LONG: 3 },
  },
}));
mock.module('../../middleware/performance', () => ({
  performanceMonitoring: (app: unknown) => app,
}));

const { updateTask } = await import('./task-mutations');
const { executeCopilotAction } = await import('../ai/copilot-action-service');
const { executeTaskTool } = await import('../mcp/task-tool-handlers');
const { batchRoutesV2 } = await import('../../routes/tasks/batch-v2');

async function batchPatch(body: unknown, taskId = 1) {
  const response = await batchRoutesV2.handle(
    new Request('http://localhost/batch/v2/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [{ id: 'a', method: 'PATCH', path: `/tasks/${taskId}`, params: body }],
      }),
    }),
  );
  const parsed = (await response.json()) as {
    results: Array<{ status: number; body?: Record<string, unknown> }>;
  };
  return parsed.results[0];
}

interface Path {
  name: string;
  cause: string;
  actor: string;
  source: string;
  /** Resolves true when the caller was told the write succeeded. */
  run: (status: string) => Promise<boolean>;
}

const failed = () => false;
const paths: Path[] = [
  {
    name: 'task update',
    cause: 'manual_block_task_update',
    actor: 'user',
    source: 'task-mutations',
    run: (status) => updateTask(db.prisma as never, 1, { status }).then(() => true, failed),
  },
  {
    name: 'copilot',
    cause: 'manual_block_copilot',
    actor: 'user',
    source: 'copilot-action-service',
    run: async (status) =>
      (await executeCopilotAction({ action: 'update_status', taskId: 1, params: { status } }))
        .success,
  },
  {
    name: 'MCP',
    cause: 'manual_block_mcp',
    actor: 'system',
    source: 'task-tool-handlers',
    run: (status) =>
      executeTaskTool('rapitas_update_task_status', { taskId: '1', status }).then(
        () => true,
        failed,
      ),
  },
  {
    name: 'batch',
    cause: 'manual_block_batch',
    actor: 'user',
    source: 'batch-v2',
    run: async (status) => (await batchPatch({ status })).status === 200,
  },
];

beforeEach(() => {
  db.reset();
  cacheCleared.length = 0;
});

describe.each(paths)('$name', ({ cause, actor, source, run }) => {
  test('blocked writes one row with the cause and the reason', async () => {
    expect(await run('blocked')).toBe(true);
    expect(db.state.task.status).toBe('blocked');
    const rows = db.holdRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ taskId: 1, cause, actor, phase: 'manual' });
    expect(rows[0].metadata).toMatchObject({ source, taskStatusTo: 'blocked' });
    expect(String(rows[0].metadata.reason).length).toBeGreaterThan(0);
  });

  test('blocking an already blocked task writes another row', async () => {
    await run('blocked');
    await run('blocked');
    expect(db.holdRows().map((r) => r.cause)).toEqual([cause, cause]);
  });

  test('an unwritable row fails the call and leaves the task as it was', async () => {
    db.state.rowCreateFails = true;
    expect(await run('blocked')).toBe(false);
    expect(db.state.task.status).toBe('in-progress');
    expect(db.state.rows).toHaveLength(0);
  });

  test('another status writes no row', async () => {
    expect(await run('todo')).toBe(true);
    expect(db.state.task.status).toBe('todo');
    expect(db.state.rows).toHaveLength(0);
  });
});

describe('batch PATCH', () => {
  test('the Prisma operator form { set } is a hold too, and other fields are written', async () => {
    const result = await batchPatch({ status: { set: 'blocked' }, title: 'renamed' });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ id: 1, status: 'blocked', title: 'renamed' });
    expect(db.holdRows().map((r) => r.cause)).toEqual(['manual_block_batch']);
    expect(cacheCleared).toEqual(['task:1', 'tasks:', 'stats:']);
  });

  test('a failed hold keeps the caches and reports an error', async () => {
    db.state.rowCreateFails = true;
    expect((await batchPatch({ status: 'blocked' })).status).toBe(500);
    expect(cacheCleared).toEqual([]);
  });
});

test('blocking a missing task writes nothing and reports the failure', async () => {
  const read = db.prisma.task.findUnique;
  db.prisma.task.findUnique = async () => null as never;
  try {
    const result = await executeCopilotAction({
      action: 'update_status',
      taskId: 1,
      params: { status: 'blocked' },
    });
    expect(result.success).toBe(false);
    expect(result.message).toBe('ステータス更新に失敗しました: Cannot block missing task 1');
    expect((await batchPatch({ status: 'blocked' })).status).toBe(500);
    await expect(
      executeTaskTool('rapitas_update_task_status', { taskId: '1', status: 'blocked' }),
    ).rejects.toThrow('Cannot block missing task 1');
    expect(db.state.task.status).toBe('in-progress');
    expect(db.state.rows).toHaveLength(0);
  } finally {
    db.prisma.task.findUnique = read;
  }
});

test('a task update racing a newer revision writes neither the hold nor a row', async () => {
  const read = db.prisma.task.findUnique;
  const update = db.prisma.task.update;
  // Another writer moves the revision after updateTask read it; the fake then honours `where`.
  db.prisma.task.findUnique = async () => {
    const seen = { ...db.state.task };
    db.state.task = { ...seen, updatedAt: new Date((seen.updatedAt as Date).getTime() + 5) };
    db.prisma.task.findUnique = read;
    return seen;
  };
  db.prisma.task.update = async (args: { data: Record<string, unknown>; where?: unknown }) => {
    const where = args.where as { updatedAt: Date };
    if (where.updatedAt.getTime() !== (db.state.task.updatedAt as Date).getTime()) {
      throw new Error('Record to update not found');
    }
    return update(args);
  };
  try {
    await expect(updateTask(db.prisma as never, 1, { status: 'blocked' })).rejects.toThrow(
      'Record to update not found',
    );
    expect(db.state.task.status).toBe('in-progress');
    expect(db.state.rows).toHaveLength(0);
  } finally {
    db.prisma.task.update = update;
    db.prisma.task.findUnique = read;
  }
});
