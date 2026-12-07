/**
 * workflow-stage-limit.requeue.integration.test
 *
 * Task 1824: handing a stuck item back to the queue when that write fails, stays unanswered or
 * arrives after the item was claimed again. Real path, see workflow-stage-limit.test-harness.
 */
import { describe, expect, mock, test } from 'bun:test';
import {
  STAGE_LIMIT_MS,
  WorkflowStageTimeoutError,
  claims,
  db,
  directQueueWrite,
  expireStageLimit,
  free,
  itemId,
  itemRow,
  mapToQueueItem,
  settleItemError,
  sleep,
  startInside,
  taskId,
  until,
} from './workflow-stage-limit.test-harness';

describe('handing a stuck item back to the queue', () => {
  test('settling the same stuck error again after a re-claim leaves the new claim alone', async () => {
    const old = mapToQueueItem(await itemRow());
    const startedAt = new Date(Date.now() + 1000);
    await db.workflowQueueItem.update({ where: { id: itemId }, data: { startedAt } });
    const broadcast = mock(() => {});

    await settleItemError(
      { queue: {} as never, broadcastItemUpdate: broadcast } as never,
      old,
      { currentPhase: 'plan_approved' } as never,
      new WorkflowStageTimeoutError(taskId, 'context', 500, STAGE_LIMIT_MS),
    );

    expect(await itemRow()).toMatchObject({ status: 'running', errorMessage: null });
    expect(broadcast).not.toHaveBeenCalled();
  });

  /** Make every write to a queue item fail (rolled back) until the returned function runs. */
  async function rejectItemWrites() {
    await db.$executeRawUnsafe(
      "CREATE TRIGGER fail_item_update BEFORE UPDATE ON WorkflowQueueItem BEGIN SELECT RAISE(ABORT, 'SQLITE_BUSY simulated'); END;",
    );
    return () => db.$executeRawUnsafe('DROP TRIGGER fail_item_update');
  }

  test('a rejected requeue write frees every claim, then lands once the database recovers', async () => {
    const { done } = await startInside('context');
    const recover = await rejectItemWrites();
    try {
      expireStageLimit();
      await done;
      expect((await itemRow()).status).toBe('running');
      expect(claims()).toEqual(free);
    } finally {
      await recover();
    }

    let row = await itemRow();
    for (const deadline = Date.now() + 30_000; row.status === 'running'; row = await itemRow()) {
      expect(Date.now()).toBeLessThan(deadline);
      await sleep(100);
    }
    expect(row).toMatchObject({ status: 'queued', retryCount: 0, currentPhase: 'plan_approved' });
    expect(row.errorMessage).toContain('"context"');
  });

  test('an unanswered requeue write frees every claim and a later attempt queues the item', async () => {
    const { done } = await startInside('context');
    let unanswered: Parameters<typeof directQueueWrite>[0] | undefined;
    // Armed only now, so the write that never answers is the requeue itself.
    directQueueWrite.mockImplementationOnce(((args: typeof unanswered) => {
      unanswered = args;
      return new Promise(() => {});
    }) as unknown as typeof directQueueWrite);

    expireStageLimit();
    await done;
    expect(unanswered?.data).toMatchObject({ status: 'queued' });
    expect(claims()).toEqual(free);
    expect((await itemRow()).status).toBe('running');

    let row = await itemRow();
    for (const end = Date.now() + 30_000; row.status === 'running'; row = await itemRow()) {
      expect(Date.now()).toBeLessThan(end);
      await sleep(100);
    }
    expect(row).toMatchObject({ status: 'queued', retryCount: 0, currentPhase: 'plan_approved' });

    // The stuck statement reaching the database after a re-claim changes nothing.
    await db.workflowQueueItem.update({
      where: { id: itemId },
      data: { status: 'running', startedAt: new Date(Date.now() + 1000), errorMessage: null },
    });
    expect(await db.workflowQueueItem.updateMany(unanswered!)).toEqual({ count: 0 });
    expect(await itemRow()).toMatchObject({ status: 'running', errorMessage: null });
  });

  test('a pending requeue retry leaves a newer claim of the item alone', async () => {
    const { done } = await startInside('context');
    const recover = await rejectItemWrites();
    directQueueWrite.mockClear();
    try {
      expireStageLimit();
      await done;
    } finally {
      await recover();
    }
    await db.workflowQueueItem.update({
      where: { id: itemId },
      data: { startedAt: new Date(Date.now() + 1000) },
    });

    // Wait for the retry's own answer; a fixed pause could end before a loaded machine ran it.
    await until(() => directQueueWrite.mock.calls.length === 2);
    expect(await directQueueWrite.mock.results[1].value).toEqual({ count: 0 });
    expect(await itemRow()).toMatchObject({ status: 'running', errorMessage: null });
  });
});
