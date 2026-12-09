/**
 * preparation-timeout-halt.test
 *
 * Task 1860: the verify phase's preparation may overrun once and be queued again;
 * the second overrun in a row halts the task. Runs through the runner's real error
 * settlement; only the database is an in-memory double.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

interface Row {
  id: number;
  taskId: number;
  cause: string;
  metadata: string;
}
let rows: Row[] = [];
let task = {
  themeId: 7 as number | null,
  workflowStatus: 'in_progress',
  haltReason: null as string | null,
  updatedAt: new Date(0),
};
/** Runs just before the conditional halt write. */
let beforeHaltWrite = () => {};
const queueWrites: Array<Record<string, unknown>> = [];

const matches = (row: Row, where: Record<string, unknown>) => {
  const or = where.OR as Array<{ cause: { in?: string[]; startsWith?: string } }>;
  return or.some(({ cause }) =>
    cause.in ? cause.in.includes(row.cause) : row.cause.startsWith(cause.startsWith!),
  );
};
const prisma = {
  task: {
    findUnique: async () => ({ ...task }),
    updateMany: async (args: { where: Record<string, unknown>; data: object }) => {
      beforeHaltWrite();
      const { haltReason, updatedAt } = args.where as { haltReason: null; updatedAt: Date };
      if (task.haltReason !== haltReason || task.updatedAt !== updatedAt) return { count: 0 };
      task = { ...task, ...args.data };
      return { count: 1 };
    },
  },
  workflowTransition: {
    create: async ({ data }: { data: Omit<Row, 'id'> }) => {
      rows.push({ ...data, id: rows.length + 1 });
    },
    findMany: async ({ where }: { where: Record<string, unknown> }) =>
      rows.filter((row) => matches(row, where)).reverse(),
  },
  workflowQueueItem: {
    updateMany: async ({ data }: { data: Record<string, unknown> }) => {
      queueWrites.push(data);
      return { count: 1 };
    },
  },
};

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noop,
  logger: noop,
  getBackendLogFilePath: () => '/tmp/fake-backend.log',
}));
mock.module('../../config/database', () => ({ prisma, ensureDatabaseConnection: async () => {} }));
const logger = await import('../../config/logger');
mock.module('../../config', () => ({ ...logger, prisma }));
mock.module('../agents/stop-task-agents', () => ({ stopTaskAgents: async () => {} }));

const { settleItemError } = await import('./workflow-runner-item-errors');
const { WorkflowStageTimeoutError } = await import('./workflow-stage-limit');
const halt = await import('./preparation-timeout-halt');
const { isHaltSideTransitionCause } = await import('./task-iteration-budget');

const TASK = 1860;
const notices: unknown[] = [];

function harness() {
  const statuses: string[] = [];
  const events: string[] = [];
  const deps = {
    queue: {
      retryIfPossible: async () => 'retried' as const,
      updateStatus: async (_id: number, status: string) => (statuses.push(status), true),
    },
    broadcastItemUpdate: (_i: number, _t: number, event: string) => void events.push(event),
  };
  const overrun = (stage = 'context', phase = 'in_progress') =>
    settleItemError(
      deps as never,
      { id: 5, taskId: TASK, startedAt: new Date(0) } as never,
      { currentPhase: phase } as never,
      new WorkflowStageTimeoutError(TASK, stage, 1_200_001, 1_200_000),
      {},
      { prisma: prisma as never, notify: async (notice) => void notices.push(notice) },
    );
  return { statuses, events, overrun };
}

beforeEach(() => {
  rows = [];
  task = {
    themeId: 7,
    workflowStatus: 'in_progress',
    haltReason: null,
    updatedAt: new Date(0),
  };
  beforeHaltWrite = () => {};
  queueWrites.length = 0;
  notices.length = 0;
});

describe('consecutive preparation overruns', () => {
  test('settleItemError halts on the second context overrun', async () => {
    const { overrun, statuses, events } = harness();
    await overrun();
    expect(task.haltReason).toBeNull();
    expect(queueWrites).toHaveLength(1);
    expect(queueWrites[0]).toMatchObject({ status: 'queued' });
    expect(String(queueWrites[0].errorMessage)).toContain('"context"');

    await overrun();
    expect(task.haltReason).toBe('repeated_preparation_timeout');
    expect(statuses).toEqual(['cancelled']);
    expect(queueWrites).toHaveLength(1);
    expect(events.at(-1)).toBe('execution_failed');
    expect(notices).toHaveLength(1);
  });

  test('second preparation overrun halts', async () => {
    const { overrun, statuses } = harness();
    await overrun('preparation');
    await overrun('preparation');
    expect(task.haltReason).toBe('repeated_preparation_timeout');
    expect(statuses).toEqual(['cancelled']);
  });

  test('a started verifier resets the count', async () => {
    const { overrun } = harness();
    await overrun();
    await halt.breakPreparationStreak(TASK, prisma as never);
    await overrun();
    expect(task.haltReason).toBeNull();
    expect(queueWrites).toHaveLength(2);
  });

  test('a started verifier with nothing to cut writes no row', async () => {
    await halt.breakPreparationStreak(TASK, prisma as never);
    expect(rows).toHaveLength(0);
  });

  test.each(['halt_released', 'phase_completed:verifier'])('%s ends the streak', async (cause) => {
    const { overrun } = harness();
    await overrun();
    rows.push({ id: rows.length + 1, taskId: TASK, cause, metadata: '{}' });
    await overrun();
    expect(task.haltReason).toBeNull();
  });

  test.each([
    ['a short stage of the verify phase', 'preflight', 'in_progress'],
    ['the context stage of another phase', 'context', 'plan_approved'],
  ])('%s is not counted', async (_name, stage, phase) => {
    const { overrun } = harness();
    await overrun(stage, phase);
    await overrun(stage, phase);
    expect(task.haltReason).toBeNull();
    expect(rows).toHaveLength(0);
    expect(queueWrites).toHaveLength(2);
  });

  test('a release between read and write wins', async () => {
    const { overrun, statuses } = harness();
    await overrun();
    beforeHaltWrite = () => (task = { ...task, updatedAt: new Date(1) });
    await overrun();
    expect(task.haltReason).toBeNull();
    expect(statuses).toEqual([]);
    expect(queueWrites).toHaveLength(2);
  });

  test('count survives a new process', async () => {
    // Only the transition row is left of the first overrun: no in-memory counter exists.
    rows.push({
      id: 1,
      taskId: TASK,
      cause: 'preparation_timeout',
      metadata: JSON.stringify({ phase: 'in_progress' }),
    });
    await harness().overrun();
    expect(task.haltReason).toBe('repeated_preparation_timeout');
  });

  test('an unreadable history falls back to the ordinary requeue', async () => {
    const findMany = prisma.workflowTransition.findMany;
    prisma.workflowTransition.findMany = async () => {
      throw new Error('db down');
    };
    try {
      await harness().overrun();
    } finally {
      prisma.workflowTransition.findMany = findMany;
    }
    expect(task.haltReason).toBeNull();
    expect(queueWrites).toHaveLength(1);
  });

  test('its records do not feed the iteration budget', () => {
    for (const cause of [
      'preparation_timeout',
      'preparation_streak_reset',
      'preparation_repeat_halted',
    ]) {
      expect(isHaltSideTransitionCause(cause)).toBe(true);
    }
  });
});
