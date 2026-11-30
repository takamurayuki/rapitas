/**
 * workflow-verifier-context テスト
 *
 * 検証役のための実測（verification_measured）が、強制の機械検査
 * （verification-gate.ts）と同じ `requireTests` で測られることを固定する。
 * 渡さないと coverage と red-state が実測に出ず、格が下の検証の緩和
 * （task 1589）がいつも成り立たない。
 */
import { beforeEach, expect, mock, test } from 'bun:test';

const passThrough = async (...args: unknown[]) => (args[args.length - 1] as () => unknown)();
mock.module('./workflow-stage-timing', () => ({ observeWorkflowStage: passThrough }));
mock.module('./workflow-context-snapshot', () => ({ snapshotSection: passThrough }));
mock.module('../../config/database', () => ({
  prisma: {
    agentSession: { findFirst: async () => ({ worktreePath: '/wt' }) },
    agentExecution: { findFirst: async () => ({ id: 5 }) },
    task: { findUnique: async () => ({ acceptanceCriteria: null }) },
  },
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => null }));
mock.module('./workflow-memory-context', () => ({ buildMemoryContext: async () => '' }));
mock.module('./workflow-hypothesis-context', () => ({ buildHypothesisContext: async () => '' }));
mock.module('./phase-critic', () => ({ buildCriticLessonsSection: async () => '' }));
mock.module('./workflow-gate-precision-context', () => ({
  buildGatePrecisionContext: async () => '',
}));
mock.module('../task/task-resolver', () => ({ resolvePreferredBaseBranch: async () => 'develop' }));
mock.module('./workflow-context-metrics', () => ({ recordContextMetrics: async () => {} }));
mock.module('./learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: async () => '',
}));
mock.module('./verify-previous-round', () => ({ buildPreviousRoundSection: async () => '' }));
mock.module('./planner-interleaving-guidance', () => ({
  withInterleavingCheck: (s: string) => s,
}));
mock.module('./red-evidence-guidance', () => ({ verifierRedEvidenceGuidance: () => '' }));
mock.module('./live-process-guidance', () => ({ liveProcessGuidance: () => '' }));
mock.module('../agents/orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: async () => [],
}));
mock.module('../agents/verification/review-diff-fingerprint', () => ({
  fingerprintDiff: () => 'fp-1',
}));
mock.module('../agents/verification/acceptance-self-check', () => ({
  resolveAcceptanceCriteria: () => [],
}));
const recordVerificationMeasurement = mock(async (..._a: unknown[]) => {});
mock.module('../agents/verification/verification-measurement-record', () => ({
  recordVerificationMeasurement,
}));

let testsRequired = true;
const requiresTestsForTask = mock((_text: string) => testsRequired);
const runAutomatedVerification = mock(async (_wt: string, _opts: Record<string, unknown>) => ({
  ok: true,
  verdict: 'pass',
  summary: '',
  changedFiles: [],
  checks: [],
}));
mock.module('../agents/verification/automated-verifier', () => ({
  runAutomatedVerification,
  renderVerificationMarkdown: () => '',
  requiresTestsForTask,
}));

let carveOutSection: () => Promise<string> = async () => '';
mock.module('./plan-growth/plan-carve-out', () => ({
  CARVE_OUT_MARKER_PREFIX: '範囲の切り出し元: #',
  withGrowthLock: <T>(_id: number, fn: () => Promise<T>) => fn(),
  carveOutGrowth: async () => ({ result: 'status_moved' }),
  recoverPendingCarveOutsInLock: async () => 0,
  recoverPendingCarveOuts: async () => 0,
  buildCarveOutVerifierSection: () => carveOutSection(),
}));

const { buildVerifierContext } = await import('./workflow-verifier-context');

const texts = { planHeader: '', diffHeader: '', instruction: '' } as unknown as Parameters<
  typeof buildVerifierContext
>[6];
const build = () =>
  buildVerifierContext(
    1589,
    'verifier',
    { title: '検証の格の決まりを緩める', description: '本文' },
    'ja',
    'standard',
    '',
    texts,
    '',
  );

beforeEach(() => {
  carveOutSection = async () => '';
  testsRequired = true;
  runAutomatedVerification.mockClear();
  requiresTestsForTask.mockClear();
});

test('実測は強制検査と同じ式の requireTests:true で測る', async () => {
  await build();
  expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
  expect(runAutomatedVerification.mock.calls[0][1].requireTests).toBe(true);
  expect(requiresTestsForTask.mock.calls[0][0]).toBe('検証の格の決まりを緩める\n本文');
  expect(recordVerificationMeasurement).toHaveBeenCalled();
});

test('テスト不要のタスクなら requireTests:false を渡す', async () => {
  testsRequired = false;
  await build();
  expect(runAutomatedVerification.mock.calls[0][1].requireTests).toBe(false);
});

test('task 1622: carved-out follow-ups reach the verifier with where to write them', async () => {
  carveOutSection = async () =>
    '# 範囲の切り出し\n\n後続タスク #77 へ切り出した。verify.md の `## 未解決の懸念事項` に書くこと。';
  const ctx = await build();
  expect(ctx).toContain('#77');
  expect(ctx).toContain('## 未解決の懸念事項');
});

test('task 1622: no carve-out, no section; a failing section never breaks the context', async () => {
  expect(await build()).not.toContain('範囲の切り出し');
  carveOutSection = async () => {
    throw new Error('db down');
  };
  expect(await build()).not.toContain('範囲の切り出し');
});
