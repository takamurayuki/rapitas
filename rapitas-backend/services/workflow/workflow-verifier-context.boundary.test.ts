/**
 * workflow-verifier-context.boundary.test
 *
 * The verifier instruction carries the plan's `## 境界条件` rows and the duty to
 * check a test per row; a plan without the table leaves the instruction as is.
 */
import { beforeEach, expect, mock, test } from 'bun:test';

let planBody: string | null = null;
const passThrough = async (...args: unknown[]) => (args[args.length - 1] as () => unknown)();
mock.module('./workflow-stage-timing', () => ({ observeWorkflowStage: passThrough }));
mock.module('./workflow-context-snapshot', () => ({ snapshotSection: passThrough }));
mock.module('../../config/database', () => ({
  prisma: {
    agentSession: { findFirst: async () => ({ worktreePath: '/wt' }) },
    agentExecution: { findFirst: async () => ({ id: 5 }) },
    task: { findUnique: async () => ({ acceptanceCriteria: null }) },
    workflowTransition: { findFirst: async () => null },
  },
}));
mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: async (_t: number, type: string) => (type === 'plan' ? planBody : null),
}));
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
mock.module('./red-evidence-guidance', () => ({ verifierRedEvidenceGuidance: () => '' }));
mock.module('./live-process-guidance', () => ({ liveProcessGuidance: () => '' }));
let diffRecords: Array<Record<string, unknown>> = [];
mock.module('../agents/orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: async () => diffRecords,
}));
mock.module('./verify-round', () => ({
  buildVerifyRoundContext: async () => '## 場面の表 SCENARIO_TABLE_ROUND',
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
  renderVerificationMarkdown: () => 'MEASURED_RESULT',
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
const { PromptSections, splitIntoSections } = await import('./resume-prompt/prompt-sections');
const { buildResumeBody, hashSections } = await import('./resume-prompt/resume-prompt-body');

const texts = { planHeader: '', diffHeader: '', instruction: '' } as unknown as Parameters<
  typeof buildVerifierContext
>[6];
const build = (sections?: InstanceType<typeof PromptSections>) =>
  buildVerifierContext(
    1589,
    'verifier',
    { title: '検証の格の決まりを緩める', description: '本文' },
    'ja',
    'standard',
    '',
    texts,
    '',
    sections,
  );

const TABLE = `## 境界条件
| 入力や状況 | 期待する振る舞い | 確かめるテストの名前 |
| --- | --- | --- |
| 空の入力 | 例外にしない | handles empty input |
`;

beforeEach(() => {
  planBody = null;
  diffRecords = [];
});

test('the verifier instruction lists each row and asks whether a test exists per row', async () => {
  planBody = `# 計画\n\n${TABLE}`;
  const ctx = await build();
  expect(ctx).toContain('境界条件');
  expect(ctx).toContain('空の入力');
  expect(ctx).toContain('handles empty input');
  expect(ctx).toContain('行ごとにテスト');
});

test('a plan without the table leaves the instruction without a boundary section', async () => {
  planBody = '# 計画\n\n本文';
  expect(await build()).not.toContain('### 境界条件');
});

test('a table that is all 該当なし adds nothing', async () => {
  planBody = `# 計画\n\n## 境界条件\n| 入力や状況 | 期待する振る舞い | 確かめるテストの名前 |\n| - | - | - |\n| 順序 | 該当なし（無し） | なし |`;
  expect(await build()).not.toContain('### 境界条件');
});
