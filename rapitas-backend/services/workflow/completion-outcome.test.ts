/**
 * completion-outcome.test
 *
 * The once-per-task rule of `recordCompletionOutcome`: what counts as already
 * recorded, concurrent calls, and failure isolation. The timeline table is an
 * in-memory stand-in that applies the query's own filters.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Event = { eventType: string; correlationId: string; payload: string };
type Where = { eventType: string; correlationId: string; payload: { contains: string } };

const events: Event[] = [];
let lookupFails = false;
const prisma = {
  timelineEvent: {
    findFirst: async ({ where }: { where: Where }) => {
      if (lookupFails) throw new Error('db is down');
      return (
        events.find(
          (e) =>
            e.eventType === where.eventType &&
            e.correlationId === where.correlationId &&
            e.payload.includes(where.payload.contains),
        ) ?? null
      );
    },
  },
};
mock.module('../../config/database', () => ({ prisma, ensureDatabaseConnection: async () => {} }));

const warns: unknown[] = [];
const logger = {
  info: () => {},
  debug: () => {},
  error: () => {},
  warn: (o: unknown) => {
    warns.push(o);
  },
};
mock.module('../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => 'backend.log',
}));

const calls: number[] = [];
let recorderThrows = false;
const event = (taskId: number, finalStatus: string): Event => ({
  eventType: 'task_outcome',
  correlationId: `task_${taskId}`,
  payload: JSON.stringify({ taskId, finalStatus }),
});
mock.module('./outcome-telemetry', () => ({
  findOutcomeModel: async () => null,
  readWorkflowArtifacts: async () => [],
  recentThemeEscalation: async () => 0,
  recordTaskOutcome: async (taskId: number, finalStatus: string) => {
    calls.push(taskId);
    if (recorderThrows) throw new Error('recorder down');
    await new Promise((r) => setTimeout(r, 20));
    events.push(event(taskId, finalStatus));
  },
}));

const { recordCompletionOutcome } = await import('./completion-outcome');

beforeEach(() => {
  events.length = 0;
  calls.length = 0;
  warns.length = 0;
  lookupFails = false;
  recorderThrows = false;
});

describe('recordCompletionOutcome', () => {
  test('records when no outcome exists', async () => {
    await recordCompletionOutcome(1);
    expect(calls).toEqual([1]);
  });

  test('a blocked outcome does not suppress completion', async () => {
    events.push(event(1, 'blocked'));
    await recordCompletionOutcome(1);
    expect(calls).toEqual([1]);
  });

  test('skips when a completed outcome is recorded', async () => {
    events.push(event(1, 'completed'));
    await recordCompletionOutcome(1);
    expect(calls).toEqual([]);
  });

  test("another task's outcome does not suppress", async () => {
    events.push(event(11, 'completed'));
    await recordCompletionOutcome(1);
    expect(calls).toEqual([1]);
  });

  test('concurrent calls record once', async () => {
    await Promise.all([recordCompletionOutcome(1), recordCompletionOutcome(1)]);
    expect(calls).toEqual([1]);
  });

  test('a throwing recorder warns once and releases the task', async () => {
    recorderThrows = true;
    await recordCompletionOutcome(1);
    expect(warns).toHaveLength(1);
    recorderThrows = false;
    await recordCompletionOutcome(1);
    expect(calls).toEqual([1, 1]);
  });

  test('skips with a warning when the lookup fails', async () => {
    lookupFails = true;
    await recordCompletionOutcome(1);
    expect(calls).toEqual([]);
    expect(warns).toHaveLength(1);
  });

  test('ignores completions written to another client', async () => {
    await recordCompletionOutcome(1, {});
    expect(calls).toEqual([]);
    await recordCompletionOutcome(1, prisma);
    expect(calls).toEqual([1]);
  });
});
