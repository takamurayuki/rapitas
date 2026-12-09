/**
 * settle-closed-pr.test
 *
 * A PR GitHub reports merged or closed leaves the candidate list only after the task's own records
 * exist: a merged PR completes the task (or notifies), a closed PR is marked and notified, the PR row
 * is synced LAST, and any failure keeps the PR a candidate so the next tick repeats it.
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
  ({ taskId: 9, prNumber: 77, integrationId: 5, mode, cwd: '/r', baseBranch: 'develop' }) as Cand;

function deps(
  over: {
    sync?: boolean;
    mark?: boolean;
    notify?: boolean;
    complete?: boolean;
    status?: string;
  } = {},
) {
  const log: string[] = [];
  return {
    log,
    d: {
      syncRow: async (i: number, p: number, s: string) => {
        if (over.sync) throw new Error('db down');
        log.push(`sync:${i}:${p}:${s}`);
      },
      mark: async (_id: number, cause: string) => {
        if (over.mark) throw new Error('mark failed');
        log.push(`mark:${cause}`);
      },
      notify: async (p: { type: string }) => {
        if (over.notify) throw new Error('notify failed');
        log.push(`notify:${p.type}`);
      },
      completeTask: async () => {
        log.push('complete');
        return over.complete ?? true;
      },
      readStatus: async () => over.status ?? 'verify_done',
    },
  };
}

beforeEach(() => resetRecoveryMemo());

describe('settleTerminalPr merged', () => {
  test('merge mode: completes, marks, notifies, then syncs the row last', async () => {
    rememberRecoveryMiss(9, 77);
    const { log, d } = deps();
    expect(await settleTerminalPr(cand(), 'merged', d)).toBe(true);
    expect(log).toEqual([
      'complete',
      'mark:auto_merged',
      'notify:auto_merge_success',
      'sync:5:77:merged',
    ]);
    expect(recoveryMissIsFresh(9, 77)).toBe(false);
  });

  test('pr mode is only notified: completion happens on green, never through a merge', async () => {
    const { log, d } = deps();
    await settleTerminalPr(cand('pr'), 'merged', d);
    expect(log).toEqual(['notify:auto_merge_failed', 'sync:5:77:merged']);
  });

  test('a base that differs from the candidate base is not completed, a person is told', async () => {
    const { log, d } = deps();
    await settleTerminalPr(cand(), 'merged', d, 'main');
    expect(log).toEqual(['notify:auto_merge_failed', 'sync:5:77:merged']);
  });

  test('completion refused (stopped / unconfirmed verifier) notifies instead of dropping silently', async () => {
    const { log, d } = deps({ complete: false });
    await settleTerminalPr(cand(), 'merged', d);
    expect(log).toEqual(['complete', 'notify:auto_merge_failed', 'sync:5:77:merged']);
  });

  test('a task another path already completed is synced without a notification', async () => {
    const { log, d } = deps({ complete: false, status: 'completed' });
    await settleTerminalPr(cand(), 'merged', d);
    expect(log).toEqual(['complete', 'sync:5:77:merged']);
  });

  test('a notification failure propagates: the row is NOT synced, so the next tick retries', async () => {
    const { log, d } = deps({ notify: true });
    expect(await settleTerminalPr(cand(), 'merged', d)).toBe(false);
    expect(log.some((l) => l.startsWith('sync'))).toBe(false);
  });

  test('a mark failure propagates before any notification or row sync', async () => {
    const { log, d } = deps({ mark: true });
    expect(await settleTerminalPr(cand(), 'merged', d)).toBe(false);
    expect(log).toEqual(['complete']);
  });

  test('settling again after a sync failure repeats the records and then syncs', async () => {
    const first = deps({ sync: true });
    expect(await settleTerminalPr(cand(), 'merged', first.d)).toBe(false);
    const second = deps();
    expect(await settleTerminalPr(cand(), 'merged', second.d)).toBe(true);
    expect(second.log.at(-1)).toBe('sync:5:77:merged');
  });
});

describe('settleTerminalPr closed', () => {
  test('marked auto_merge_pr_closed and notified before the row is synced', async () => {
    const { log, d } = deps();
    expect(await settleTerminalPr(cand(), 'closed', d)).toBe(true);
    expect(log).toEqual([
      'mark:auto_merge_pr_closed',
      'notify:auto_merge_failed',
      'sync:5:77:closed',
    ]);
  });

  test('a failed sync reports false so the candidate stays', async () => {
    const { d } = deps({ sync: true });
    expect(await settleTerminalPr(cand(), 'closed', d)).toBe(false);
  });

  test('the default row sync is keyed by integration + PR number, not linkedTaskId', async () => {
    updateMany.mockClear();
    const { d } = deps();
    const { syncRow: _unused, ...rest } = d;
    await settleTerminalPr(cand(), 'closed', rest);
    const arg = updateMany.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(arg.where).toEqual({ integrationId: 5, prNumber: 77, state: 'open' });
  });
});
