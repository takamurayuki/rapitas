/**
 * watcher-tick-conflict-resolved.test
 *
 * Task 1975. The REAL AutoMergeWatcher.tick calls markConflictResolved for each admitted candidate,
 * before runCandidate, and not for a candidate the task guard refuses.
 */
import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  fx,
  spies,
  installWatcherHarness,
  resetHarness,
} from '../../github-outage/__tests__/watcher-harness';

installWatcherHarness();

const order: string[] = [];
const resolved = spies.markConflictResolved;
resolved.mockImplementation(async (c: unknown) => {
  order.push(`resolved:${(c as { taskId: number }).taskId}`);
  return true;
});

let watcher: { tick: () => Promise<void> };

beforeAll(async () => {
  watcher = (await import('../../auto-merge-watcher')).AutoMergeWatcher.getInstance();
});

beforeEach(() => {
  resetHarness();
  resolved.mockClear();
  order.length = 0;
  fx.tasks = [{ taskId: 1965, prNumber: 2147 }];
  fx.completedAt = new Date();
  spies.readPrSnapshot.mockImplementation(async () => ({ state: 'open', fingerprint: 'fp-1' }));
  spies.readPrChecks.mockImplementation(async () => {
    order.push('runCandidate');
  });
});

describe('tick wiring', () => {
  test('tick records the return record for a resolved-conflict candidate', async () => {
    fx.checks.set(2147, 'pending');
    await watcher.tick();
    expect(resolved).toHaveBeenCalledTimes(1);
    expect((resolved.mock.calls[0] as unknown[])[0]).toMatchObject({
      taskId: 1965,
      prNumber: 2147,
    });
    expect(order[0]).toBe('resolved:1965');
    expect(order).toContain('runCandidate');
  });

  test('a candidate the guard refuses is not read for a resolved conflict', async () => {
    fx.guardOk = false;
    await watcher.tick();
    expect(resolved).not.toHaveBeenCalled();
  });
});
