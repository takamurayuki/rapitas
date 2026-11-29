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
