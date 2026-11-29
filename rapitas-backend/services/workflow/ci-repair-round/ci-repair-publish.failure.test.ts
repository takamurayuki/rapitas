/**
 * ci-repair-publish failure tests — the stop paths of the implementer-end
 * publication (task 1599, verify round 1 findings R1–R3): a stop after a
 * rejected first push, a crash inside the publication, and a lost CAS on the
 * blocked write must each leave no push and no verifier start behind.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { describe, expect, mock, test } from 'bun:test';

// Queue items of the real-ownership case (R3): the runner's isItemStillOwned
// and the production releaseRunningQueueItem share this in-memory table.
const items = new Map<number, { taskId: number; status: string; errorMessage?: string }>();
const db = {
  workflowQueueItem: {
    findUnique: async (a: { where: { id: number } }) => items.get(a.where.id) ?? null,
    updateMany: async (a: {
      where: { taskId: number; status: string };
      data: { status: string; errorMessage: string };
    }) => {
      let count = 0;
      for (const it of items.values()) {
        if (it.taskId === a.where.taskId && it.status === a.where.status) {
          Object.assign(it, { status: a.data.status, errorMessage: a.data.errorMessage });
          count++;
        }
      }
      return { count };
    },
  },
};
mock.module('../../../config', () => ({ prisma: db }));
mock.module('../../../config/database', () => ({ prisma: db }));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

const { pushCiRepairFixIfDue, publishCiRepairFixBeforeVerify } =
  await import('./ci-repair-publish');
const { releaseRunningQueueItem } = await import('./publish-default-deps');
const { isItemStillOwned } = await import('../awaiting-ci-lookup');
const { fakeDeps, makeRepo } = await import('./ci-repair-publish.fixture');

describe('R2: a stop after the first push was rejected', () => {
  test('withholds the second push after the merge', async () => {
    // isCancelled: round start, before the first push, before the re-push.
    const repo = makeRepo({ remoteAhead: true, cancelled: [false, false, true] });
    const r = await pushCiRepairFixIfDue(1, fakeDeps(repo));
    expect(r.outcome).toBe('canceled');
    expect(repo.pushAttempts).toBe(1);
    expect(repo.pushes).toEqual([]);
  });

  test('a stop is never settled as a publish failure, and the verifier is not started', async () => {
    const repo = makeRepo({ remoteAhead: true, cancelled: [false, false, true] });
    const blocked: number[] = [];
    const ok = await publishCiRepairFixBeforeVerify(1, {
      ...fakeDeps(repo),
      block: async (id) => void blocked.push(id),
    });
    expect(ok).toBe(false);
    expect(repo.records).toEqual([]);
    expect(blocked).toEqual([]);
  });
});

describe('R1: the publication crashes', () => {
  test('is recorded as publish_crashed, blocks, and returns false without throwing', async () => {
    const repo = makeRepo();
    const blocked: number[] = [];
    const ok = await publishCiRepairFixBeforeVerify(1, {
      ...fakeDeps(repo),
      resolveTarget: async () => {
        throw new Error('ENOENT worktree');
      },
      block: async (id) => void blocked.push(id),
    });
    expect(ok).toBe(false);
    expect(repo.records).toHaveLength(1);
    expect(repo.records[0]).toMatchObject({ cause: 'ci_repair_publish_failed' });
    expect(repo.records[0].metadata).toMatchObject({
      outcome: 'publish_crashed',
      reason: 'ENOENT worktree',
    });
    expect(blocked).toEqual([1]);
    expect(repo.released).toEqual([1]);
    expect(repo.pushes).toEqual([]);
  });
});

describe('R3: the blocked write loses its CAS', () => {
  test('retries once, then still releases the queue item and never throws', async () => {
    const repo = makeRepo({ preSaveOk: false });
    let attempts = 0;
    const ok = await publishCiRepairFixBeforeVerify(1, {
      ...fakeDeps(repo),
      block: async () => {
        attempts++;
        throw new Error('Record to update not found');
      },
    });
    expect(ok).toBe(false);
    expect(attempts).toBe(2);
    expect(repo.released).toEqual([1]);
  });

  test('a failing release is swallowed', async () => {
    const repo = makeRepo({ preSaveOk: false });
    const ok = await publishCiRepairFixBeforeVerify(1, {
      ...fakeDeps(repo),
      block: async () => {},
      releaseQueueItem: async () => {
        throw new Error('db down');
      },
    });
    expect(ok).toBe(false);
  });

  test('with a queue owner, the runner sees the item is no longer ours and stops', async () => {
    items.set(42, { taskId: 1599, status: 'running' });
    items.set(43, { taskId: 7, status: 'running' });
    expect(await isItemStillOwned(42)).toBe(true);
    const repo = makeRepo({ preSaveOk: false });
    await publishCiRepairFixBeforeVerify(1599, {
      ...fakeDeps(repo),
      block: async () => {
        throw new Error('Record to update not found');
      },
      releaseQueueItem: (taskId, outcome) => releaseRunningQueueItem(taskId, outcome),
    });
    expect(await isItemStillOwned(42)).toBe(false);
    expect(items.get(42)).toMatchObject({
      status: 'failed',
      errorMessage: 'ci_repair_publish_failed: presave_failed',
    });
    // Another task's item is untouched.
    expect(await isItemStillOwned(43)).toBe(true);
  });
});
