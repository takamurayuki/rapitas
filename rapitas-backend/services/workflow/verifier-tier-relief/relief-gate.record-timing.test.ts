/**
 * relief-gate.record-timing test
 *
 * Task 1589 (plan 表 E, 項目12): a pass (`proceeded:true`) enters the tier
 * ledger only from the post-jury re-judgement (`reliefMode:'evaluate'`) and
 * only when the jury completion record of the same key is an explicit pass —
 * for eligible verifiers exactly as for relieved ones. A pre-jury `pending`
 * call, or a verdict the jury stopped, never enters the denominator or the
 * 30-pass threshold. Drives the real verifier-eligibility, relief-gate,
 * relief-ledger and relief-notify.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  EXISTING_WORKTREE,
  appendEventMock,
  failedCompletion,
  installReliefEvidenceMocks,
  passingCompletion,
  recordedTierVerdicts,
  reliefEvidence,
  resetReliefEvidence,
} from './relief-evidence.fixture';

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

let verifierModel = 'claude-opus-5-5';
let implementerModel = 'claude-opus-5-5';
/** Ledger rows already in the DB before the run (seeded passes). */
let seededRows: Array<{ id: number; payload: string; createdAt: Date }> = [];
/** What loadTierLedger reads: seeded rows + verdicts appended by this run. */
const ledgerRows = () => [
  ...seededRows,
  ...recordedTierVerdicts().map((p, i) => ({
    id: 100_000 + i,
    payload: JSON.stringify(p),
    createdAt: new Date(2026, 10, 28, 12, 0, i),
  })),
];
mock.module('../../../config/database', () => ({
  prisma: {
    workflowTransition: { findFirst: async () => null, findMany: async () => [] },
    agentExecution: {
      findFirst: async () => ({
        modelName: verifierModel,
        status: 'completed',
        session: { mode: 'workflow-verifier' },
      }),
      findMany: async () => [{ modelName: implementerModel }],
    },
    agentSession: { findFirst: async () => ({ worktreePath: EXISTING_WORKTREE }) },
    task: {
      findUnique: async () => ({ title: '検証の格', description: '本文' }),
      findMany: async () => [],
    },
    knowledgeEntry: { findMany: async () => [] },
    notification: { findFirst: async () => null },
    timelineEvent: {
      findFirst: async () => null,
      findMany: async (a: { where: { eventType: string; id?: { gt: number } }; take?: number }) =>
        a.where.eventType === 'verifier_tier_verdict'
          ? ledgerRows()
              .filter((r) => r.id > (a.where.id?.gt ?? 0))
              .slice(0, a.take ?? Infinity)
          : [],
    },
  },
}));
installReliefEvidenceMocks();
mock.module('../review-hold', () => ({ holdForHumanReview: async () => 'held' }));
mock.module('../transition-recorder', () => ({ recordTransition: async () => undefined }));
const createNotification = mock(async (p: Record<string, unknown>) => ({ id: 1, ...p }));
mock.module('../../communication/notification-service', () => ({ createNotification }));

const { holdIfVerifierIneligible } = await import('../verifier-eligibility');
const { loadTierLedger } = await import('./relief-ledger');
const { notifyTierComparisonIfDue } = await import('./relief-notify');

type Mode = 'pending' | 'evaluate';
const judge = (source: 'http_save' | 'cli_epilogue', reliefMode: Mode) =>
  holdIfVerifierIneligible({ taskId: 1589, source, reliefMode });
const premiumPair = () => {
  verifierModel = 'claude-opus-5-5';
  implementerModel = 'claude-opus-5-5';
};
const standardPair = () => {
  verifierModel = 'claude-sonnet-5-5';
  implementerModel = 'claude-sonnet-5-5';
};
const PAIRS = [
  ['premium/premium', premiumPair, 'http_save'],
  ['standard/standard', standardPair, 'cli_epilogue'],
] as const;

beforeEach(() => {
  premiumPair();
  seededRows = [];
  resetReliefEvidence(true);
  createNotification.mockClear();
});

describe('when an eligible pass is recorded', () => {
  test.each(PAIRS)('T1/T2 (%s): a pre-jury pending call records nothing', async (_l, pair, src) => {
    pair();
    const r = await judge(src, 'pending');
    expect(r.outcome).toBe('ok');
    expect(recordedTierVerdicts()).toEqual([]);
  });

  test.each(PAIRS)('T3 (%s): after a jury FAIL nothing is recorded', async (_l, pair, src) => {
    pair();
    reliefEvidence.completion = failedCompletion();
    const r = await judge(src, 'evaluate');
    expect(r.outcome).toBe('ok');
    expect(recordedTierVerdicts()).toEqual([]);
  });

  test.each(PAIRS)(
    'T4 (%s): after a jury pass one eligible pass is recorded',
    async (_l, pair, src) => {
      pair();
      await judge(src, 'evaluate');
      expect(recordedTierVerdicts()).toEqual([
        expect.objectContaining({ proceeded: true, belowTier: false, verifySha256: 'sha-1' }),
      ]);
    },
  );

  test('a jury record that is unknown, has no run id, or is missing records nothing', async () => {
    for (const c of [
      passingCompletion({ verdict: 'unknown' }),
      passingCompletion({ juryRunId: undefined }),
      null,
    ]) {
      reliefEvidence.completion = c;
      await judge('http_save', 'evaluate');
    }
    expect(recordedTierVerdicts()).toEqual([]);
  });

  test('the jury pass must be for the CURRENT diff: a pass on an older diff records nothing', async () => {
    reliefEvidence.fingerprint = 'fp-2';
    await judge('http_save', 'evaluate');
    expect(recordedTierVerdicts()).toEqual([]);
  });

  test('a failed jury read records nothing and never throws', async () => {
    appendEventMock.mockClear();
    reliefEvidence.verifySha256 = null;
    await judge('cli_epilogue', 'evaluate');
    expect(recordedTierVerdicts()).toEqual([]);
  });
});

describe('the 30-pass threshold counts only post-jury passes (T6・T7)', () => {
  const seedStandardPasses = (n: number) => {
    seededRows = Array.from({ length: n }, (_, i) => ({
      id: i + 1,
      payload: JSON.stringify({
        taskId: 2000 + i,
        verifySha256: `sha-seed-${i}`,
        verifierTier: 'standard',
        belowTier: false,
        relieved: false,
        proceeded: true,
      }),
      createdAt: new Date(2026, 10, 27, 0, 0, i),
    }));
  };

  test('T6: 30 passes + one eligible standard verdict the jury failed → 30, no notice', async () => {
    seedStandardPasses(30);
    standardPair();
    reliefEvidence.completion = failedCompletion();
    await judge('http_save', 'pending');
    await judge('http_save', 'evaluate');
    const ledger = await loadTierLedger(new Date(2026, 10, 29));
    expect(ledger?.standardProceeded).toBe(30);
    expect(await notifyTierComparisonIfDue(ledger)).toBe(false);
    expect(createNotification).not.toHaveBeenCalled();
  });

  test('T7: 30 passes + one eligible standard verdict the jury passed → 31, one notice', async () => {
    seedStandardPasses(30);
    standardPair();
    await judge('http_save', 'pending');
    await judge('http_save', 'evaluate');
    const ledger = await loadTierLedger(new Date(2026, 10, 29));
    expect(ledger?.standardProceeded).toBe(31);
    expect(await notifyTierComparisonIfDue(ledger)).toBe(true);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });
});
