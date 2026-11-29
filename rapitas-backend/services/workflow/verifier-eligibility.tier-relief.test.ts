/**
 * verifier-eligibility.tier-relief テスト
 *
 * task 1589: 検証役の格が実行役より下であることだけが理由の不適格は、同じ差分の
 * 実測（lint・型・テスト・RED・動作確認・行数・生成物）と差分レビューの pass が
 * 揃えば ineligible_verifier で止めずに進める。どちらかが欠けるか落ちていれば、
 * これまでどおり保留する。economy・未登録・未報告・読み取り失敗は緩和しない。
 * 実物の verifier-eligibility と relief-gate を通して確かめる（修正前は、
 * 条件が揃っていても held になる）。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import {
  EXISTING_WORKTREE,
  installReliefEvidenceMocks,
  passingCompletion,
  recordedTierVerdicts,
  reliefEvidence,
  resetReliefEvidence,
} from './verifier-tier-relief/relief-evidence.fixture';

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger }));

type Run = { modelName: string | null; status?: string; session: { mode: string } } | null;
let verifierRun: Run = null;
let implementerRuns: string[] = [];
let dbDown = false;
let latestVerifyCause: string | null = null;
let worktreePath: string | null = EXISTING_WORKTREE;

mock.module('../../config/database', () => ({
  prisma: {
    workflowTransition: {
      findFirst: async () => (latestVerifyCause ? { cause: latestVerifyCause } : null),
    },
    agentExecution: {
      findFirst: async () => {
        if (dbDown) throw new Error('db down');
        return verifierRun;
      },
      findMany: async () => implementerRuns.map((modelName) => ({ modelName })),
    },
    agentSession: { findFirst: async () => (worktreePath ? { worktreePath } : null) },
    task: { findUnique: async () => ({ title: '検証の格', description: '本文' }) },
  },
}));
installReliefEvidenceMocks();
const holdForHumanReview = mock(
  async (_p: Record<string, unknown>): Promise<'held' | 'cas_lost'> => 'held',
);
mock.module('./review-hold', () => ({ holdForHumanReview }));
const recordTransition = mock(async (_p: Record<string, unknown>) => undefined);
mock.module('./transition-recorder', () => ({ recordTransition }));

const { holdIfVerifierIneligible } = await import('./verifier-eligibility');

const run = (modelName: string | null, status = 'completed'): Run => ({
  modelName,
  status,
  session: { mode: 'workflow-verifier' },
});
/** Premium implementation verified by a standard model: below tier, nothing else wrong. */
const belowTier = () => {
  implementerRuns = ['claude-opus-5-5'];
  verifierRun = run('claude-sonnet-5-5');
};
const judge = (source: 'http_save' | 'cli_epilogue' | 'merge_watcher' = 'http_save') =>
  holdIfVerifierIneligible({ taskId: 1589, source });

beforeEach(() => {
  verifierRun = null;
  implementerRuns = ['claude-sonnet-5-5'];
  dbDown = false;
  latestVerifyCause = null;
  worktreePath = EXISTING_WORKTREE;
  resetReliefEvidence(true);
  holdForHumanReview.mockReset().mockResolvedValue('held');
  recordTransition.mockClear();
});

describe('格が下の検証の緩和', () => {
  test('機械検査7種と差分レビューが合格なら、格が下でも保留せずに進め、緩和を記録する', async () => {
    belowTier();
    const r = await judge();
    expect(r.outcome).toBe('ok');
    expect(holdForHumanReview).not.toHaveBeenCalled();
    expect(recordedTierVerdicts()).toEqual([
      expect.objectContaining({
        taskId: 1589,
        belowTier: true,
        relieved: true,
        proceeded: true,
        verifierModel: 'claude-sonnet-5-5',
        verifierTier: 'standard',
        executorTier: 'premium',
        executorVerified: true,
        verifySha256: 'sha-1',
        criteriaRevision: 'rev-1',
        diffFingerprint: 'fp-1',
        missing: [],
      }),
    ]);
  });

  test.each([
    ['実測がない', () => (reliefEvidence.measurement = null), 'measurement'],
    [
      'テスト必須なのに coverage がない',
      () => {
        const m = reliefEvidence.measurement!;
        m.checks = m.checks.filter((c) => c.name !== 'coverage');
      },
      'coverage',
    ],
    [
      'RED（red-state）がない',
      () => {
        const m = reliefEvidence.measurement!;
        m.checks = m.checks.filter((c) => c.name !== 'red-state');
      },
      'red-state',
    ],
    [
      'lint が落ちている',
      () => {
        const m = reliefEvidence.measurement!;
        m.checks = m.checks.map((c) => (c.name === 'lint' ? { ...c, ok: false } : c));
      },
      'lint',
    ],
    [
      '起動設定があるのに動作確認がない',
      () => (reliefEvidence.runtimeConfigured = true),
      'runtime',
    ],
    ['差分レビューの完了記録がない', () => (reliefEvidence.completion = null), 'jury_completion'],
    [
      '差分レビューが fail',
      () => (reliefEvidence.completion = passingCompletion({ verdict: 'fail' })),
      'jury_verdict',
    ],
    [
      '差分レビューが unknown',
      () => (reliefEvidence.completion = passingCompletion({ verdict: 'unknown' })),
      'jury_verdict',
    ],
    [
      'レビュー席が1つ欠けている',
      () =>
        (reliefEvidence.completion = passingCompletion({
          seats: [{ seatId: 'reviewer-1', role: 'reviewer', verdict: 'pass' }],
        })),
      'jury_seats',
    ],
  ])('%s なら ineligible_verifier で保留する', async (_label, breakIt, missing) => {
    belowTier();
    breakIt();
    const r = await judge();
    expect(r.outcome).toBe('held');
    const arg = holdForHumanReview.mock.calls[0][0];
    expect(arg.reason).toBe('ineligible_verifier');
    expect((arg.extra as { reliefMissing: string[] }).reliefMissing).toContain(missing);
    expect(arg.detail).toContain(missing);
    expect(recordedTierVerdicts()).toEqual([
      expect.objectContaining({ belowTier: true, relieved: false, proceeded: false }),
    ]);
  });

  test('今の差分の指紋が完了記録と違えば保留する', async () => {
    belowTier();
    reliefEvidence.fingerprint = 'fp-2';
    expect((await judge()).outcome).toBe('held');
  });

  test('worktree が消えた後は、同じ verify.md と版の緩和の記録があれば進める', async () => {
    belowTier();
    worktreePath = null;
    reliefEvidence.events.verifier_tier_verdict = [
      { payload: { relieved: true, verifySha256: 'sha-1', criteriaRevision: 'rev-1' } },
    ];
    expect((await judge('merge_watcher')).outcome).toBe('ok');
    // Later completion paths ask every minute: they never add ledger rows.
    expect(recordedTierVerdicts()).toEqual([]);
  });

  test('worktree が消えていて、緩和の記録が別の verify.md のものなら保留する', async () => {
    belowTier();
    worktreePath = null;
    reliefEvidence.events.verifier_tier_verdict = [
      { payload: { relieved: true, verifySha256: 'sha-0', criteriaRevision: 'rev-1' } },
    ];
    expect((await judge('merge_watcher')).outcome).toBe('held');
  });

  test.each([
    ['economy（Haiku）', () => (verifierRun = run('claude-haiku-5-5'))],
    ['未登録のモデル', () => (verifierRun = run('claude-sonnet-4-20250514'))],
    ['モデル未報告', () => (verifierRun = run(null))],
    ['記録の読み取り失敗', () => (dbDown = true)],
  ])('%s は条件が揃っていても緩和しない', async (_label, setup) => {
    implementerRuns = ['claude-opus-5-5'];
    setup();
    expect((await judge()).outcome).not.toBe('ok');
    expect(holdForHumanReview).toHaveBeenCalledTimes(1);
    expect(recordedTierVerdicts()).toEqual([]);
  });

  test('実行役が未確認（premium とみなす）でも、条件が揃えば進め、未確認を記録する', async () => {
    implementerRuns = [];
    verifierRun = run('claude-sonnet-5-5');
    expect((await judge('cli_epilogue')).outcome).toBe('ok');
    expect(recordedTierVerdicts()[0]).toMatchObject({ relieved: true, executorVerified: false });
  });

  test('pending なら記録も保留もせず relief_pending を返す', async () => {
    belowTier();
    const r = await holdIfVerifierIneligible({
      taskId: 1589,
      source: 'http_save',
      reliefMode: 'pending',
    });
    expect(r.outcome).toBe('relief_pending');
    expect(holdForHumanReview).not.toHaveBeenCalled();
    expect(recordedTierVerdicts()).toEqual([]);
  });

  test('CLI 後処理で緩和が通ったら、残っている先送りの記録を決着させる', async () => {
    belowTier();
    latestVerifyCause = 'verifier_eligibility_deferred';
    await judge('cli_epilogue');
    expect(recordTransition.mock.calls.map((c) => c[0].cause)).toEqual([
      'verifier_eligibility_settled',
    ]);
  });

  test('適格な判定も分母として記録する（保存時の経路だけ）', async () => {
    verifierRun = run('claude-opus-5-5');
    await judge('http_save');
    await judge('merge_watcher');
    const recs = recordedTierVerdicts();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ belowTier: false, proceeded: true, verifierTier: 'premium' });
  });
});
