/**
 * queue-retry.test
 *
 * Task 1618: with a claim, every write of retryQueueItem is conditional on id + running +
 * startedAt, and a miss is reported through onSuperseded. Without a claim it writes as before.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const logger = { info() {}, debug() {}, warn() {}, error() {} };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

let row: Record<string, unknown> | null;
let matched = 1;
const updateMock = mock(async (_args: unknown) => ({}));
const updateManyMock = mock(async (_args: unknown) => ({ count: matched }));
mock.module('../../../config', () => ({
  prisma: {
    workflowQueueItem: {
      findUnique: async () => row,
      update: updateMock,
      updateMany: updateManyMock,
    },
  },
}));
let outage = false;
mock.module('../queue-provider-gate', () => ({ isProviderOutageFailure: async () => outage }));
mock.module('../queue-skip-policy', () => ({
  isNonRunnableTaskSkip: (reason?: string) => reason === 'not runnable',
}));

const { retryQueueItem } = await import('./queue-retry');

const T1 = new Date('2026-11-29T00:00:00.000Z');
const markFailed = mock(async (_message: string) => {});
const onSuperseded = mock(() => {});
const claim = { startedAt: T1, onSuperseded };

/** Each write path: its failure reason, retryCount, expected status and return value. */
const PATHS = [
  { name: 'not runnable', reason: 'not runnable', retryCount: 0, status: 'cancelled', out: false },
  { name: 'provider outage', reason: 'outage', retryCount: 0, status: 'queued', out: true },
  { name: 'ordinary retry', reason: 'boom', retryCount: 0, status: 'queued', out: true },
  { name: 'budget spent', reason: 'boom', retryCount: 3, status: 'failed', out: false },
];

beforeEach(() => {
  matched = 1;
  outage = false;
  for (const m of [updateMock, updateManyMock, markFailed, onSuperseded]) m.mockClear();
});

const seed = (retryCount: number, status = 'running') => {
  row = { id: 5, taskId: 9, status, retryCount, maxRetries: 3 };
};

describe('retryQueueItem with a claim', () => {
  for (const path of PATHS) {
    test(`${path.name}: writes only under the claim`, async () => {
      seed(path.retryCount);
      outage = path.reason === 'outage';
      expect(await retryQueueItem(5, path.reason, markFailed, claim)).toBe(path.out);
      expect(updateManyMock.mock.calls[0][0]).toMatchObject({
        where: { id: 5, status: 'running', startedAt: T1 },
        data: { status: path.status },
      });
      expect(updateMock).not.toHaveBeenCalled();
      expect(markFailed).not.toHaveBeenCalled();
      expect(onSuperseded).not.toHaveBeenCalled();
    });

    test(`${path.name}: a write that matches nothing is reported as superseded`, async () => {
      seed(path.retryCount);
      outage = path.reason === 'outage';
      matched = 0;
      expect(await retryQueueItem(5, path.reason, markFailed, claim)).toBe(false);
      expect(onSuperseded).toHaveBeenCalledTimes(1);
    });
  }

  test('a missing or already settled row is superseded without a write', async () => {
    row = null;
    expect(await retryQueueItem(5, 'boom', markFailed, claim)).toBe(false);
    for (const status of ['cancelled', 'completed']) {
      seed(0, status);
      expect(await retryQueueItem(5, 'boom', markFailed, claim)).toBe(false);
    }
    expect(onSuperseded).toHaveBeenCalledTimes(3);
    expect(updateManyMock).not.toHaveBeenCalled();
  });
});

describe('retryQueueItem without a claim', () => {
  test('re-queues by id and fails through markFailed as before', async () => {
    seed(0);
    expect(await retryQueueItem(5, 'boom', markFailed)).toBe(true);
    expect(updateMock.mock.calls[0][0]).toMatchObject({ where: { id: 5 } });
    seed(3);
    expect(await retryQueueItem(5, 'boom', markFailed)).toBe(false);
    expect(markFailed).toHaveBeenCalledWith('Max retries (3) exceeded — last error: boom');
    expect(updateManyMock).not.toHaveBeenCalled();
  });
});
