/**
 * workflow-handlers-resume-decision-hold テスト（task 1537）
 *
 * 回答後の再投入の前に受付箱を照合し、残る判断や人の除外があれば再投入を
 * 保留することを確かめる。照合・判定の本体は差し替える。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const calls: string[] = [];
let excluded = false;
let kinds: string[] = [];
let checkThrows = false;
let syncThrows = false;

mock.module('../../../config', () => ({
  prisma: {
    task: {
      findUnique: async () => {
        calls.push('read-flag');
        return { autoRunExcluded: excluded };
      },
    },
  },
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../../services/supervision/decision-inbox-service', () => ({
  syncDecisionInbox: async () => {
    calls.push('sync');
    if (syncThrows) throw new Error('db down');
    return { excluded: [], released: [] };
  },
  ghPrStateFetcher: async () => ({}),
}));
mock.module('../../../services/supervision/decision-inbox-prisma-store', () => ({
  createPrismaInboxStore: () => ({}),
  createPrismaExclusionStore: () => ({}),
}));
mock.module('../../../services/supervision/decision-inbox-task-check', () => ({
  findPendingDecisionKinds: async () => {
    calls.push('check');
    if (checkThrows) throw new Error('gh down');
    return kinds;
  },
}));

const { redispatchHeldByDecision, reconcileDecisionsAfterAnswer } =
  await import('./workflow-handlers-resume-decision-hold');

beforeEach(() => {
  calls.length = 0;
  excluded = false;
  kinds = [];
  checkThrows = false;
  syncThrows = false;
});

describe('redispatchHeldByDecision', () => {
  test('reconciles before reading the flag, so the inbox’s own released exclusion does not hold', async () => {
    expect(await redispatchHeldByDecision(1, true)).toBe(false);
    expect(calls).toEqual(['sync', 'read-flag', 'check']);
  });

  test('a person’s exclusion holds the auto-run path only', async () => {
    excluded = true;
    expect(await redispatchHeldByDecision(1, true)).toBe(true);
    expect(await redispatchHeldByDecision(1, false)).toBe(false);
  });

  test('a remaining decision holds', async () => {
    kinds = ['securitySpec'];
    expect(await redispatchHeldByDecision(1, false)).toBe(true);
  });

  test('a failed check holds; a failed reconcile does not throw', async () => {
    syncThrows = true;
    checkThrows = true;
    expect(await redispatchHeldByDecision(1, false)).toBe(true);
    await expect(reconcileDecisionsAfterAnswer(1, 'answer')).resolves.toBeUndefined();
  });
});
