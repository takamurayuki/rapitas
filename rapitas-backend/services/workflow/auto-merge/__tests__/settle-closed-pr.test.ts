/**
 * settle-closed-pr.test
 *
 * A PR GitHub reports merged or closed leaves the candidate list on the first sighting:
 * the row is synced by integration + PR number (not linkedTaskId), a closed PR is marked and
 * notified, a failed sync leaves everything untouched, and a merged hand-off clears caches.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const updateMany = mock(async (_a: unknown) => ({ count: 1 }));
mock.module('../../../../config/database', () => ({
  prisma: { gitHubPullRequest: { updateMany } },
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

const { settleTerminalPr } = await import('../settle-closed-pr');
const { rememberRecoveryMiss, recoveryMissIsFresh, resetRecoveryMemo } =
  await import('../recovery-memo');
type Cand = Parameters<typeof settleTerminalPr>[0];

const cand = (mode: 'merge' | 'pr' = 'merge'): Cand =>
  ({ taskId: 9, prNumber: 77, integrationId: 5, mode, cwd: '/r' }) as Cand;

function deps(syncFails = false) {
  const log = {
    sync: [] as unknown[][],
    mark: [] as string[],
    notify: [] as string[],
  };
  return {
    log,
    d: {
      syncRow: async (...a: unknown[]) => {
        if (syncFails) throw new Error('db down');
        log.sync.push(a);
      },
      mark: async (_id: number, cause: string) => void log.mark.push(cause),
      notify: async (p: { type: string }) => void log.notify.push(p.type),
    },
  };
}

beforeEach(() => resetRecoveryMemo());

describe('settleTerminalPr', () => {
  test('merged: row synced by integration + PR number, recovery memo dropped, no mark', async () => {
    rememberRecoveryMiss(9, 77);
    const { log, d } = deps();
    expect(await settleTerminalPr(cand(), 'merged', d)).toBe(true);
    expect(log.sync).toEqual([[5, 77, 'merged']]);
    expect(recoveryMissIsFresh(9, 77)).toBe(false);
    expect(log.mark).toEqual([]);
    expect(log.notify).toEqual([]);
  });

  test('merged in pr mode is notified because recovery never completes it', async () => {
    const { log, d } = deps();
    await settleTerminalPr(cand('pr'), 'merged', d);
    expect(log.notify).toEqual(['auto_merge_failed']);
  });

  test('closed: marked auto_merge_pr_closed and notified once', async () => {
    const { log, d } = deps();
    expect(await settleTerminalPr(cand(), 'closed', d)).toBe(true);
    expect(log.sync).toEqual([[5, 77, 'closed']]);
    expect(log.mark).toEqual(['auto_merge_pr_closed']);
    expect(log.notify).toEqual(['auto_merge_failed']);
  });

  test('sync failure: nothing marked or notified, candidate stays for the next tick', async () => {
    const { log, d } = deps(true);
    expect(await settleTerminalPr(cand(), 'closed', d)).toBe(false);
    expect(log.mark).toEqual([]);
    expect(log.notify).toEqual([]);
  });

  test('the default row sync is keyed by integration + PR number, not linkedTaskId', async () => {
    updateMany.mockClear();
    await settleTerminalPr(cand(), 'merged', { mark: async () => {} });
    const arg = updateMany.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(arg.where).toEqual({ integrationId: 5, prNumber: 77, state: 'open' });
  });
});
