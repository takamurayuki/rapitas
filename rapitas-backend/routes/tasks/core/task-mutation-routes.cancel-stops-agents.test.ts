/**
 * task-mutation-routes.cancel-stops-agents.test
 *
 * PATCH /tasks/:id with status `cancelled` stops the task's queue items and agents (task 2303).
 * The route and the stop service are real; the database, updateTask and the agent stop are doubles.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';

const order: string[] = [];
let leftovers: { id: number }[] = [];
let recheckFails = false;

const queueUpdateMany = mock(async (_args: unknown) => {
  order.push('queue');
  return { count: 0 };
});
const executionFindMany = mock(async (_args: unknown) => {
  order.push('recheck');
  if (recheckFails) throw new Error('db down');
  return leftovers;
});
const prisma = {
  workflowQueueItem: { updateMany: queueUpdateMany },
  agentExecution: { findMany: executionFindMany },
};

const stopTaskAgents = mock(async (_taskId: number, _opts?: unknown) => {
  order.push('stop');
  return { stoppedCount: 0, executionIds: [] as number[] };
});
const stopExecutions = mock(async (ids: number[], _reason: string) => ids);

const silent = () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} });
mock.module('../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../../config/logger', () => ({ createLogger: silent, logger: silent() }));
mock.module('../../../services/agents/stop-task-agents', () => ({
  stopTaskAgents,
  stopExecutions,
}));
const realTaskService = { ...(await import('../../../services/task/task-service')) };
mock.module('../../../services/task/task-service', () => ({
  ...realTaskService,
  updateTask: async (_db: unknown, id: number) => {
    order.push('save');
    return { id };
  },
}));

const { errorHandler } = await import('../../../middleware/error-handler');
const { taskMutationRoutes } = await import('./task-mutation-routes');
const app = new Elysia().use(errorHandler).use(taskMutationRoutes);

async function patch(body: Record<string, unknown>) {
  const res = await app.handle(
    new Request('http://localhost/5', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return res.status;
}

beforeEach(() => {
  order.length = 0;
  leftovers = [];
  recheckFails = false;
  queueUpdateMany.mockClear();
  executionFindMany.mockClear();
  stopTaskAgents.mockClear();
  stopExecutions.mockClear();
});

describe('PATCH /tasks/:id cancelling a task (task 2303)', () => {
  test('calls stopTaskAgents once when a task is cancelled', async () => {
    expect(await patch({ status: 'cancelled' })).toBe(200);
    expect(stopTaskAgents).toHaveBeenCalledTimes(1);
    expect(stopTaskAgents).toHaveBeenCalledWith(5, { errorMessage: 'Task cancelled' });
    expect(stopExecutions).not.toHaveBeenCalled();
  });

  test('cancels queue items before stopping agents', async () => {
    await patch({ status: 'cancelled' });
    expect(order).toEqual(['save', 'queue', 'stop', 'recheck']);
    expect(queueUpdateMany.mock.calls[0][0]).toMatchObject({
      where: { taskId: 5, status: { in: ['queued', 'running', 'waiting_approval'] } },
      data: { status: 'cancelled', errorMessage: 'Task cancelled' },
    });
  });

  test('stops executions left after stopTaskAgents', async () => {
    leftovers = [{ id: 31 }, { id: 32 }];
    expect(await patch({ status: 'cancelled' })).toBe(200);
    expect(stopExecutions).toHaveBeenCalledWith([31, 32], 'Task cancelled');
    expect(executionFindMany.mock.calls[0][0]).toMatchObject({
      where: {
        session: { config: { taskId: 5 } },
        status: { in: ['running', 'pending', 'waiting_for_input', 'canceling'] },
      },
    });
  });

  test('does not stop agents for other updates', async () => {
    for (const body of [
      { title: 'renamed' },
      { status: 'todo' },
      { status: 'in-progress' },
      { status: 'done' },
      { status: 'Cancelled' },
    ]) {
      expect(await patch(body)).toBe(200);
    }
    expect(stopTaskAgents).not.toHaveBeenCalled();
    expect(queueUpdateMany).not.toHaveBeenCalled();
  });

  test('stops again on a repeated cancel', async () => {
    await patch({ status: 'cancelled' });
    await patch({ status: 'cancelled' });
    expect(stopTaskAgents).toHaveBeenCalledTimes(2);
  });

  test('returns an error when stopping fails', async () => {
    stopTaskAgents.mockImplementationOnce(async () => {
      throw new Error('stop not persisted');
    });
    expect(await patch({ status: 'cancelled' })).toBeGreaterThanOrEqual(500);
  });

  test('returns an error when the recheck fails', async () => {
    recheckFails = true;
    expect(await patch({ status: 'cancelled' })).toBeGreaterThanOrEqual(500);
  });
});
