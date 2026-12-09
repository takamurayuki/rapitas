/**
 * settle-closed-pr.test
 *
 * A PR GitHub reports merged or closed is settled by completion first, then ONE transaction that
 * claims the PR row and writes the transition and notification: any failure rolls everything back
 * (the PR stays a candidate), a concurrent second settle writes nothing, and an unknown base never
 * completes the task.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Fake = {
  claimCount: number;
  failOn: 'notify' | 'transition' | null;
  log: string[];
};
const fake: Fake = { claimCount: 1, failOn: null, log: [] };

const tx = {
  gitHubPullRequest: {
    updateMany: async (a: { where: Record<string, unknown>; data: { state: string } }) => {
      fake.log.push(`claim:${JSON.stringify(a.where)}:${a.data.state}`);
      return { count: fake.claimCount };
    },
  },
  workflowTransition: {
    create: async (a: { data: { cause: string } }) => {
      if (fake.failOn === 'transition') throw new Error('transition down');
      fake.log.push(`transition:${a.data.cause}`);
    },
  },
  notification: {
    findFirst: async () => null,
    create: async (a: { data: { type: string } }) => {
      if (fake.failOn === 'notify') throw new Error('notify down');
      fake.log.push(`notify:${a.data.type}`);
    },
  },
};
mock.module('../../../../config/database', () => ({
  prisma: {
    // A real transaction rolls back on throw; the fake records that the callback threw.
    $transaction: async (cb: (t: typeof tx) => Promise<boolean>) => {
      const before = fake.log.length;
      try {
        return await cb(tx);
      } catch (err) {
        fake.log.splice(before); // rolled back
        throw err;
      }
    },
  },
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

const { settleTerminalPr } = await import('../settle-closed-pr');
const { rememberRecoveryMiss, recoveryMissIsFresh, resetRecoveryMemo } =
  await import('../recovery-memo');
type Cand = Parameters<typeof settleTerminalPr>[0];

const cand = (mode: 'merge' | 'pr' = 'merge'): Cand =>
  ({
    taskId: 9,
    prNumber: 77,
    integrationId: 5,
    repository: 'o/r',
    mode,
    cwd: '/r',
    baseBranch: 'develop',
  }) as Cand;

function deps(over: { complete?: boolean; status?: string } = {}) {
  const calls: string[] = [];
  return {
    calls,
    d: {
      completeTask: async () => {
        calls.push('complete');
        return over.complete ?? true;
      },
      readStatus: async () => over.status ?? 'completed',
    },
  };
}

beforeEach(() => {
  resetRecoveryMemo();
  fake.claimCount = 1;
  fake.failOn = null;
  fake.log = [];
});

describe('settleTerminalPr merged', () => {
  test('completes, then claims the row and writes the transition and notification together', async () => {
    rememberRecoveryMiss(9, 77, 'o/r');
    const { calls, d } = deps();
    expect(await settleTerminalPr(cand(), 'merged', d, 'develop')).toBe(true);
    expect(calls).toEqual(['complete']);
    expect(fake.log).toEqual([
      'claim:{"integrationId":5,"prNumber":77,"state":"open"}:merged',
      'transition:auto_merged',
      'notify:auto_merge_success',
    ]);
    expect(recoveryMissIsFresh(9, 77, 'o/r')).toBe(false);
  });

  test('an unknown base never completes the task: a person is told', async () => {
    const { calls, d } = deps({ status: 'verify_done' });
    await settleTerminalPr(cand(), 'merged', d);
    expect(calls).toEqual([]);
    expect(fake.log.filter((l) => !l.startsWith('claim'))).toEqual(['notify:auto_merge_failed']);
  });

  test('a different base is not completed either', async () => {
    const { calls, d } = deps({ status: 'verify_done' });
    await settleTerminalPr(cand(), 'merged', d, 'main');
    expect(calls).toEqual([]);
    expect(fake.log).toContain('notify:auto_merge_failed');
  });

  test('pr mode is only notified: completion happens on green, never through a merge', async () => {
    const { calls, d } = deps({ status: 'verify_done' });
    await settleTerminalPr(cand('pr'), 'merged', d, 'develop');
    expect(calls).toEqual([]);
    expect(fake.log).toContain('notify:auto_merge_failed');
  });

  test('completion refused (stopped / unconfirmed verifier) notifies instead of dropping silently', async () => {
    const { d } = deps({ complete: false, status: 'verify_done' });
    await settleTerminalPr(cand(), 'merged', d, 'develop');
    expect(fake.log).toContain('notify:auto_merge_failed');
    expect(fake.log).not.toContain('transition:auto_merged');
  });

  test('a notification failure rolls the row claim back: nothing is recorded, the PR stays a candidate', async () => {
    fake.failOn = 'notify';
    const { d } = deps();
    expect(await settleTerminalPr(cand(), 'merged', d, 'develop')).toBe(false);
    expect(fake.log).toEqual([]);
  });

  test('a transition failure rolls back too (no PR row synced without its record)', async () => {
    fake.failOn = 'transition';
    const { d } = deps();
    expect(await settleTerminalPr(cand(), 'merged', d, 'develop')).toBe(false);
    expect(fake.log).toEqual([]);
  });

  test('a retry after the first attempt failed still writes the record (task already completed)', async () => {
    fake.failOn = 'transition';
    const first = deps();
    await settleTerminalPr(cand(), 'merged', first.d, 'develop');
    fake.failOn = null;
    const second = deps({ complete: false }); // completeTask is a no-op the second time
    expect(await settleTerminalPr(cand(), 'merged', second.d, 'develop')).toBe(true);
    expect(fake.log).toContain('transition:auto_merged');
  });

  test('a concurrent second settle (row no longer open) writes no second record', async () => {
    fake.claimCount = 0;
    const { d } = deps();
    expect(await settleTerminalPr(cand(), 'merged', d, 'develop')).toBe(true);
    expect(fake.log.filter((l) => !l.startsWith('claim'))).toEqual([]);
  });
});

describe('settleTerminalPr closed', () => {
  test('marked auto_merge_pr_closed and notified in the same transaction as the row claim', async () => {
    const { d } = deps({ status: 'verify_done' });
    expect(await settleTerminalPr(cand(), 'closed', d)).toBe(true);
    expect(fake.log).toEqual([
      'claim:{"integrationId":5,"prNumber":77,"state":"open"}:closed',
      'transition:auto_merge_pr_closed',
      'notify:auto_merge_failed',
    ]);
  });

  test('the row claim is keyed by integration + PR number, not linkedTaskId', async () => {
    const { d } = deps({ status: 'verify_done' });
    await settleTerminalPr(cand(), 'closed', d);
    expect(fake.log[0]).not.toContain('linkedTaskId');
  });
});
