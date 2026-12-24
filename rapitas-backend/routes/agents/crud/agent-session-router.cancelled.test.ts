/**
 * agent-session-router.cancelled.test
 *
 * POST /agents/sessions/:id/stop keeps a cancelled task cancelled and still returns any
 * other task to `todo` (task 2303). The database and the process stop are doubles.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';

let taskStatus = 'in-progress';

const prisma = {
  agentSession: {
    findUnique: async () => ({ config: { taskId: 5 } }),
    update: async () => ({}),
  },
  agentExecution: {
    findMany: async () => [],
    updateMany: async () => ({ count: 0 }),
  },
  task: {
    update: async (args: { data: { status: string } }) => {
      taskStatus = args.data.status;
      return {};
    },
    updateMany: async (args: { where: { status?: { not: string } }; data: { status: string } }) => {
      if (args.where.status?.not === taskStatus) return { count: 0 };
      taskStatus = args.data.status;
      return { count: 1 };
    },
  },
};

const silent = () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} });
mock.module('../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../../config/logger', () => ({ createLogger: silent, logger: silent() }));
mock.module('../../../services/agents/stop-task-agents', () => ({
  stopExecutions: async (ids: number[]) => ids,
  stopTaskAgents: async () => ({ stoppedCount: 0, executionIds: [] }),
}));
mock.module('../../../services/agents/resumable-execution', () => ({
  isResumableInterrupted: () => false,
  getCurrentActiveExecutionIds: async () => [],
  getLiveTaskIdsForActiveExecutions: async () => new Set<number>(),
}));

const { agentSessionRouter } = await import('./agent-session-router');
const app = new Elysia().use(agentSessionRouter);

const stop = async () => {
  const res = await app.handle(
    new Request('http://localhost/agents/sessions/7/stop', { method: 'POST' }),
  );
  expect(res.status).toBe(200);
};

beforeEach(() => {
  taskStatus = 'in-progress';
});

describe('POST /agents/sessions/:id/stop (task 2303)', () => {
  test('keeps a cancelled task cancelled', async () => {
    taskStatus = 'cancelled';
    await stop();
    expect(taskStatus).toBe('cancelled');
  });

  test('returns an in-progress task to todo', async () => {
    await stop();
    expect(taskStatus).toBe('todo');
  });
});
