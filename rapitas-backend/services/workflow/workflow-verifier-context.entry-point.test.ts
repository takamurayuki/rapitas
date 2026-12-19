/**
 * workflow-verifier-context.entry-point.test
 *
 * The verifier instruction carries the plan's `## 本番の入口` rows and the duty to
 * check an entry-point test exists and fails without the component; a plan
 * without the table leaves the instruction as is.
 */
import { beforeEach, expect, mock, test } from 'bun:test';

let planBody: string | null = null;
let diffKind: 'none' | 'screen' = 'none';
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
mock.module('../agents/orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: async () => [],
}));
// NOTE: Isolates the measurement job — otherwise it spawns real git against the fake '/wt' and times out (the entry-point section does not depend on it).
mock.module('./verifier-ground-truth', () => ({ buildGroundTruthBlock: async () => '' }));
mock.module('./verify-round', () => ({ buildVerifyRoundContext: async () => '## ROUND' }));
mock.module('../agents/verification/review-diff-fingerprint', () => ({
  fingerprintDiff: () => 'fp-1',
}));
mock.module('../agents/verification/acceptance-self-check', () => ({
  resolveAcceptanceCriteria: () => [],
}));
mock.module('../agents/verification/verification-measurement-record', () => ({
  recordVerificationMeasurement: mock(async (..._a: unknown[]) => {}),
}));
mock.module('../agents/verification/automated-verifier', () => ({
  runAutomatedVerification: async () => ({
    ok: true,
    verdict: 'pass',
    summary: '',
    changedFiles: [],
    checks: [],
  }),
  renderVerificationMarkdown: () => 'MEASURED_RESULT',
  requiresTestsForTask: () => true,
}));
mock.module('./plan-growth/plan-carve-out', () => ({
  CARVE_OUT_MARKER_PREFIX: '範囲の切り出し元: #',
  withGrowthLock: <T>(_id: number, fn: () => Promise<T>) => fn(),
  carveOutGrowth: async () => ({ result: 'status_moved' }),
  recoverPendingCarveOutsInLock: async () => 0,
  recoverPendingCarveOuts: async () => 0,
  buildCarveOutVerifierSection: async () => '',
}));

mock.module('./screen-mock/screen-diff-check', () => ({
  checkScreenDiff: async () =>
    diffKind === 'screen' ? { kind: 'screen', files: ['src/A.tsx'] } : { kind: 'none' },
}));

const { buildVerifierContext } = await import('./workflow-verifier-context');

const texts = { planHeader: '', diffHeader: '', instruction: '' } as unknown as Parameters<
  typeof buildVerifierContext
>[6];
const build = (language = 'ja', role: 'verifier' | 'auto_verifier' = 'verifier') =>
  buildVerifierContext(
    1826,
    role,
    { title: '入口', description: '本文' },
    language,
    'standard',
    '',
    texts,
    '',
  );

const TABLE = `## 本番の入口
| 部品 | 本番の入口 | 確かめるテストの名前 |
| --- | --- | --- |
| foo() | routes/x.ts POST /x | foo reached via POST /x |
`;

beforeEach(() => {
  planBody = null;
  diffKind = 'none';
});

test('the verifier instruction lists each row and asks for an entry test that fails without the component', async () => {
  planBody = `# 計画\n\n${TABLE}`;
  const ctx = await build();
  expect(ctx).toContain('### 本番の入口');
  expect(ctx).toContain('foo() ← routes/x.ts POST /x');
  expect(ctx).toContain('部品を外すと落ちる');
  expect(await build('en')).toContain('fails when the component is removed');
});

test('a plan without the table or with all 該当なし adds no entry-point section', async () => {
  for (const p of [
    '# 計画\n\n本文',
    null,
    '## 本番の入口\n本文だけ',
    '## 本番の入口\n| 部品 | 本番の入口 | 確かめるテストの名前 |\n| - | - | - |\n| - | 該当なし（docs のみ） | - |',
  ]) {
    planBody = p;
    expect(await build()).not.toContain('### 本番の入口');
  }
});

test('the verifier is told to capture the screen when the diff has one', async () => {
  for (const role of ['verifier', 'auto_verifier'] as const) {
    diffKind = 'screen';
    expect(await build('ja', role)).toContain('.wf-screens/result.png');
    diffKind = 'none';
    expect(await build('ja', role)).not.toContain('.wf-screens/result.png');
  }
});
