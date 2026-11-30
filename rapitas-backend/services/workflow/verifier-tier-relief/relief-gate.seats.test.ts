/**
 * relief-gate.seats test
 *
 * Task 1589 (plan 表 D の R2・R3, and the verifier's counterexamples R1・R2
 * from 2026-11-28): the below-tier relief reads the review seats ONLY from the
 * jury completion record of this exact key — never from another run's
 * `adversarial_review` event — and it stops (not relieved) when the evidence
 * could not be read: a worktree that still exists but whose diff could not be
 * fingerprinted, or a runtime config that exists but has an error.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { join } from 'path';
import {
  EXISTING_WORKTREE,
  installReliefEvidenceMocks,
  passingCompletion,
  recordedTierVerdicts,
  reliefEvidence,
  resetReliefEvidence,
} from './relief-evidence.fixture';

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));
let worktreePath: string | null = EXISTING_WORKTREE;
mock.module('../../../config/database', () => ({
  prisma: {
    agentSession: { findFirst: async () => (worktreePath ? { worktreePath } : null) },
    task: { findUnique: async () => ({ title: '検証の格', description: '本文' }) },
  },
}));
installReliefEvidenceMocks();

const { evaluateTierRelief } = await import('./relief-gate');

const judge = (source = 'http_save') =>
  evaluateTierRelief({
    taskId: 1589,
    source,
    judgement: {
      verifierModel: 'claude-sonnet-5-5',
      verifierTier: 'standard',
      executor: { modelId: 'claude-opus-5-5', vendor: null, tier: 'premium', verified: true },
    },
  });
/** Another run's review event for the SAME diff with both reviewer seats passing. */
const strayReviewEvent = () => ({
  payload: {
    diffFingerprint: 'fp-1',
    seats: [
      { seatId: 'reviewer-1', role: 'reviewer', verdict: 'pass' },
      { seatId: 'reviewer-2', role: 'reviewer', verdict: 'pass' },
    ],
  },
});

beforeEach(() => {
  worktreePath = EXISTING_WORKTREE;
  resetReliefEvidence(true);
});

describe('seats come from the completion record only (表 D)', () => {
  test('R2: a completion record without seats is not relieved, even if a same-diff event has both seats', async () => {
    reliefEvidence.completion = passingCompletion({ seats: undefined });
    reliefEvidence.events.adversarial_review = [strayReviewEvent()];
    const r = await judge();
    expect(r.relieved).toBe(false);
    expect(r.missing).toContain('jury_seats');
  });

  test('R3: the completion record says reviewer-2 did not answer — another run passing both does not help', async () => {
    reliefEvidence.completion = passingCompletion({
      seats: [
        { seatId: 'reviewer-1', role: 'reviewer', verdict: 'pass' },
        { seatId: 'reviewer-2', role: 'reviewer', verdict: 'unknown' },
      ],
    });
    reliefEvidence.events.adversarial_review = [strayReviewEvent()];
    expect((await judge()).relieved).toBe(false);
  });

  test('R3: with both seats answered on the completion record itself, it is relieved', async () => {
    reliefEvidence.events.adversarial_review = [];
    const r = await judge();
    expect(r).toEqual({ relieved: true, missing: [] });
    expect(recordedTierVerdicts()).toEqual([
      expect.objectContaining({ relieved: true, proceeded: true, diffFingerprint: 'fp-1' }),
    ]);
  });
});

describe('unreadable evidence stops the relief (verifier R1・R2)', () => {
  test('R1: an existing worktree whose diff cannot be fingerprinted does not fall back to an old relief', async () => {
    reliefEvidence.fingerprint = null;
    reliefEvidence.events.verifier_tier_verdict = [
      { payload: { relieved: true, verifySha256: 'sha-1', criteriaRevision: 'rev-1' } },
    ];
    const r = await judge('merge_watcher');
    expect(r.relieved).toBe(false);
    expect(r.missing).toEqual(['diff_fingerprint']);
  });

  test('R1: only a worktree directory that no longer exists uses the recorded relief', async () => {
    worktreePath = join(EXISTING_WORKTREE, 'no-such-worktree-1589');
    reliefEvidence.fingerprint = null;
    reliefEvidence.events.verifier_tier_verdict = [
      { payload: { relieved: true, verifySha256: 'sha-1', criteriaRevision: 'rev-1' } },
    ];
    expect((await judge('merge_watcher')).relieved).toBe(true);
  });

  test('R1: no worktree on record and no recorded relief: not relieved', async () => {
    worktreePath = null;
    const r = await judge('merge_watcher');
    expect(r).toEqual({ relieved: false, missing: ['worktree_gone'] });
  });

  test('R2: a runtime config with an error is held even when an old runtime check passed', async () => {
    reliefEvidence.runtimeError = 'invalid JSON';
    const m = reliefEvidence.measurement!;
    m.checks = [...m.checks, { name: 'runtime', ran: true, ok: true, errorCount: 0, details: '' }];
    const r = await judge();
    expect(r.relieved).toBe(false);
    expect(r.missing).toContain('runtime_config');
  });

  test('R2: no runtime config at all is "not applicable" and does not hold', async () => {
    reliefEvidence.runtimeError = null;
    reliefEvidence.runtimeConfigured = false;
    expect((await judge()).relieved).toBe(true);
  });
});
