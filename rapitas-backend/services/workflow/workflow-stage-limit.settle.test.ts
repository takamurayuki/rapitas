/**
 * workflow-stage-limit.settle.test
 *
 * settleItemError for a stuck preparation stage (task 1824): the item goes back to `queued`
 * without spending retry budget, however the write fails (unreachable database, rolled back
 * statement, no answer at all). Timers are fired by the test; no real time passes.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';

type Write = () => Promise<{ count: number }>;
const applied: Write = async () => ({ count: 1 });
const notOurs: Write = async () => ({ count: 0 });
const dbDown: Write = async () => {
  throw new Error("Can't reach database server");
};
const rolledBack: Write = async () => {
  throw new Error('Transaction already closed: the timeout was 5000 ms');
};
const noAnswer: Write = () => new Promise(() => {});

let script: Write[] = [];
const updateMany = mock((_args: { where: unknown; data: Record<string, unknown> }) =>
  (script.shift() ?? applied)(),
);
const prisma = {
  workflowQueueItem: { updateMany },
  // Read by the ordinary-error path only.
  workflowTransition: { findMany: async () => [] },
};
mock.module('../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));
const logger = await import('../../config/logger');
mock.module('../../config', () => ({ ...logger, prisma }));
mock.module('../agents/stop-task-agents', () => ({ stopTaskAgents: async () => {} }));

const { settleItemError } = await import('./workflow-runner-item-errors');
const { WorkflowStageTimeoutError } = await import('./workflow-stage-limit');

const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
const timers = new Map<number, { ms: number; fn: () => void }>();
let nextTimer = 0;
globalThis.setTimeout = ((fn: () => void, ms = 0) => {
  timers.set(++nextTimer, { ms, fn });
  return nextTimer;
}) as unknown as typeof setTimeout;
globalThis.clearTimeout = ((id: number) =>
  void timers.delete(id)) as unknown as typeof clearTimeout;
afterAll(() => {
  globalThis.setTimeout = real.set;
  globalThis.clearTimeout = real.clear;
});
beforeEach(() => {
  timers.clear();
  updateMany.mockClear();
});

const flush = () => new Promise<void>((r) => setImmediate(r));
/** Fire the only pending timer and report its delay. */
async function fireTimer(): Promise<number> {
  expect(timers.size).toBe(1);
  const [[id, timer]] = [...timers];
  timers.delete(id);
  timer.fn();
  await flush();
  return timer.ms;
}

const claimedAt = new Date('2026-12-06T13:19:17.000Z');
const item = { id: 5519, taskId: 1806, startedAt: claimedAt } as never;
const execution = { currentPhase: 'plan_approved' } as never;
const stuck = new WorkflowStageTimeoutError(1806, 'context', 120_007, 120_000);

function setup(writes: Write[]) {
  script = [...writes];
  const broadcast = mock(() => {});
  const retry = mock(async () => true);
  const deps = { queue: { retryIfPossible: retry }, broadcastItemUpdate: broadcast };
  const settle = () => settleItemError(deps as never, item, execution, stuck);
  return { settle, broadcast, retry };
}

describe('settleItemError with a stuck stage', () => {
  test('requeues once, under the claim only, and records stage and wait', async () => {
    const { settle, broadcast, retry } = setup([applied]);
    await settle();
    expect(updateMany).toHaveBeenCalledTimes(1);
    const [{ where, data }] = updateMany.mock.calls[0];
    expect(where).toEqual({ id: 5519, status: 'running', startedAt: claimedAt });
    expect(data).toMatchObject({ status: 'queued', currentPhase: 'plan_approved' });
    expect(data.errorMessage).toContain('"context"');
    expect(data.errorMessage).toContain('120007');
    expect(retry).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(timers.size).toBe(0);
  });

  test.each([
    ['the database is unreachable for a moment', [dbDown]],
    ['the write times out and is rolled back', [rolledBack]],
    ['it keeps failing several times', [dbDown, rolledBack, dbDown, rolledBack]],
  ])('%s: retried until the item is queued', async (_case, failures) => {
    const { settle, broadcast, retry } = setup([...failures, applied]);
    await settle();
    expect(broadcast).not.toHaveBeenCalled();
    for (let i = 0; i < failures.length; i += 1) await fireTimer();
    expect(updateMany).toHaveBeenCalledTimes(failures.length + 1);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(timers.size).toBe(0);
  });

  test('the retry interval doubles from 1s and stops growing at 30s', async () => {
    const { settle } = setup(Array.from({ length: 7 }, () => dbDown));
    await settle();
    const delays: number[] = [];
    for (let i = 0; i < 7; i += 1) delays.push(await fireTimer());
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  test.each([
    ['someone else took the item before the retry', [dbDown, notOurs]],
    ['the write landed but its answer was lost', [rolledBack, notOurs]],
  ])('%s: the retry stops without touching anything', async (_case, writes) => {
    const { settle, broadcast } = setup(writes);
    await settle();
    await fireTimer();
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(timers.size).toBe(0);
    expect(broadcast).not.toHaveBeenCalled();
  });

  /** A write the test answers later (or never). */
  function held() {
    let answer: (count: number) => void = () => {};
    let fail: () => void = () => {};
    const promise = new Promise<{ count: number }>((resolve, reject) => {
      answer = (count) => resolve({ count });
      fail = () => reject(new Error('late failure'));
    });
    return { write: () => promise, answer, fail };
  }

  /** Settle with an unanswered first write and let its answer deadline pass. */
  async function releaseUnanswered(writes: Write[]) {
    const context = setup(writes);
    let returned = false;
    const settling = context.settle().then(() => (returned = true));
    await flush();
    expect(returned).toBe(false);
    expect(await fireTimer()).toBe(5000);
    await settling;
    return context;
  }

  test('an unanswered write frees the runner slot and is still retried until queued', async () => {
    const { broadcast } = await releaseUnanswered([noAnswer, applied]);
    expect(broadcast).not.toHaveBeenCalled();
    expect(await fireTimer()).toBe(1000);
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(timers.size).toBe(0);
  });

  test('writes that stay unanswered one after another keep being retried', async () => {
    const { broadcast } = await releaseUnanswered([noAnswer, noAnswer, noAnswer, applied]);
    const delays: number[] = [];
    for (let i = 0; i < 5; i += 1) delays.push(await fireTimer());
    expect(delays).toEqual([1000, 5000, 2000, 5000, 4000]);
    expect(updateMany).toHaveBeenCalledTimes(4);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(timers.size).toBe(0);
  });

  test('an unanswered write followed by a lost claim stops there', async () => {
    const { broadcast } = await releaseUnanswered([noAnswer, notOurs]);
    await fireTimer();
    expect(timers.size).toBe(0);
    expect(broadcast).not.toHaveBeenCalled();
  });

  test('the old write landing late is reported once and cancels the pending retry', async () => {
    const first = held();
    const { broadcast } = await releaseUnanswered([first.write]);
    first.answer(1);
    await flush();
    await fireTimer(); // the retry already booked: must not write again
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(timers.size).toBe(0);
  });

  test('the old write answering after the retry saw it landed is still reported once', async () => {
    const first = held();
    const { broadcast } = await releaseUnanswered([first.write, notOurs]);
    await fireTimer();
    first.answer(1);
    await flush();
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(timers.size).toBe(0);
  });

  test('the old write failing late does not start a second retry chain', async () => {
    const first = held();
    await releaseUnanswered([first.write, applied]);
    first.fail();
    await flush();
    expect(timers.size).toBe(1);
    await fireTimer();
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(timers.size).toBe(0);
  });

  test('a client that throws before returning a promise is retried too', async () => {
    const thrown: Write = () => {
      throw new Error('client not ready');
    };
    const { settle, broadcast } = setup([thrown, applied]);
    await settle();
    await fireTimer();
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  test('an ordinary error still takes the retry path, not requeue-without-retry', async () => {
    const { retry, broadcast } = setup([]);
    const deps = { queue: { retryIfPossible: retry }, broadcastItemUpdate: broadcast };
    await settleItemError(deps as never, item, execution, new Error('plain failure'));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(updateMany).not.toHaveBeenCalled();
  });
});
