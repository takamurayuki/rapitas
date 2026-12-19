/**
 * workflow-verifier-context テスト
 *
 * 検証役のための実測（verification_measured）が、強制の機械検査
 * （verification-gate.ts）と同じ `requireTests` で測られることを固定する。
 * 渡さないと coverage と red-state が実測に出ず、格が下の検証の緩和
 * （task 1589）がいつも成り立たない。
 */
import { beforeEach, expect, mock, test } from 'bun:test';

let hasWorktree = true;
let jobAvailable = false;
const passThrough = async (...args: unknown[]) => (args[args.length - 1] as () => unknown)();
mock.module('./workflow-stage-timing', () => ({ observeWorkflowStage: passThrough }));
mock.module('./workflow-context-snapshot', () => ({ snapshotSection: passThrough }));
mock.module('../../config/database', () => ({
  prisma: {
    agentSession: { findFirst: async () => (hasWorktree ? { worktreePath: '/wt' } : null) },
    agentExecution: { findFirst: async () => ({ id: 5 }) },
    task: { findUnique: async () => ({ acceptanceCriteria: null }) },
    workflowTransition: { findFirst: async () => null },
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
let diffRecords: Array<Record<string, unknown>> = [];
let diffFails = false;
mock.module('../agents/orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: async () => {
    if (diffFails) throw new Error('git failed');
    return diffRecords;
  },
}));
mock.module('./verify-round', () => ({
  buildVerifyRoundContext: async () => '## 場面の表 SCENARIO_TABLE_ROUND',
}));
mock.module('../agents/verification/review-diff-fingerprint', () => ({
  fingerprintDiff: (records: unknown) => `fp:${JSON.stringify(records)}`,
}));
// The role texts use the module's other exports, so keep the real ones.
const selfCheck = await import('../agents/verification/acceptance-self-check');
mock.module('../agents/verification/acceptance-self-check', () => ({
  ...selfCheck,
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

// NOTE: the ground truth now measures through a verification job first
// (verifier-ground-truth.job.test.ts); unavailable here so these cases keep
// pinning the direct run's inputs. Mirrors every value export.
mock.module('./verification-job-runner', () => ({
  beginVerificationRun: async () => {
    if (!jobAvailable) throw new Error('job path not under test here');
    return { runId: 'run-1', cacheInputsBefore: {}, keyBefore: 'k' };
  },
  runVerificationGateAndRecord: async () => ({
    ok: true,
    verdict: 'pass',
    summary: '',
    changedFiles: [],
    checks: [],
  }),
  buildCacheInputs: async () => ({}),
  computeVerificationCacheKey: async () => null,
}));

// Mirrors every value export of the module.
mock.module('./verification-job-store', () => ({
  PROCESS_INSTANCE_ID: 'proc',
  STALE_RUNNING_MS: 1,
  correlationIdFor: (id: number) => `verification-${id}`,
  recordJobStart: async () => {},
  recordJobFinish: async () => {},
  getJobByRunId: async () => {
    return {
      runId: 'run-1',
      status: 'completed',
      revision: 'abc123',
      acceptanceCriteria: ['c1', 'c2'],
      checks: [{ name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 42 }],
    };
  },
  getLatestJob: async () => null,
  findReusablePassingJob: async () => null,
}));

// The dispatcher also loads the other roles' builders; the verifier path never calls them.
mock.module('./workflow-researcher-context', () => ({ buildResearcherContext: async () => '' }));
mock.module('./workflow-planner-context', () => ({ buildPlannerContext: async () => '' }));
mock.module('./workflow-implementer-context', () => ({ buildImplementerContext: async () => '' }));

const { buildVerifierContext } = await import('./workflow-verifier-context');
const { buildRoleContext } = await import('./workflow-context-builder');
const { PromptSections, splitIntoSections } = await import('./resume-prompt/prompt-sections');
const { buildResumeBody, hashSections } = await import('./resume-prompt/resume-prompt-body');

const texts = { planHeader: '', diffHeader: '', instruction: '' } as unknown as Parameters<
  typeof buildVerifierContext
>[6];
const build = (sections?: InstanceType<typeof PromptSections>, language: 'ja' | 'en' = 'ja') =>
  buildVerifierContext(
    1589,
    'verifier',
    { title: '検証の格の決まりを緩める', description: '本文' },
    language,
    'standard',
    '',
    texts,
    '',
    sections,
  );

// The production entry: the role dispatcher with the real Japanese / English role texts.
const buildViaEntry = (
  language: 'ja' | 'en' = 'ja',
  role: 'verifier' | 'auto_verifier' = 'verifier',
) =>
  buildRoleContext(
    2071,
    role,
    { title: '差分の本文を貼らない', description: '本文' },
    language,
    'standard',
  );

beforeEach(() => {
  carveOutSection = async () => '';
  testsRequired = true;
  hasWorktree = true;
  jobAvailable = false;
  diffRecords = [];
  diffFails = false;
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

test('task 1779: the short verifier body carries this run measurement and scenario table, not the diff', async () => {
  diffRecords = [
    {
      filename: 'services/a.ts',
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: 'PATCH_BODY',
    },
  ];
  const sections = new PromptSections();
  const ctx = await build(sections);
  expect(ctx).not.toContain('PATCH_BODY');
  const parts = splitIntoSections(ctx, sections.list());
  expect(parts).not.toBeNull();

  const body = buildResumeBody({
    sections: parts!,
    previous: hashSections(parts!),
    role: 'verifier',
    language: 'ja',
  });
  expect(body).toContain('MEASURED_RESULT');
  expect(body).toContain('SCENARIO_TABLE_ROUND');
  expect(body).not.toContain('PATCH_BODY');
  expect(body).not.toContain('(+');
  expect(body).toMatch(/modified\s+services\/a\.ts/);
  expect(body).toContain('git merge-base HEAD origin/develop');
  expect(body).toContain('git status');
  expect(body).toContain('前回の diff と実測は判定に使わない');
});

test('task 1779: with no diff the verifier is still told not to judge on the previous one', async () => {
  const sections = new PromptSections();
  const parts = splitIntoSections(await build(sections), sections.list())!;
  const body = buildResumeBody({
    sections: parts,
    previous: hashSections(parts),
    role: 'verifier',
    language: 'ja',
  });
  expect(body).toContain('前回の diff と実測は判定に使わない');
  expect(body).toContain('git diff');
});

test('実測が無くても作れない理由が入る', async () => {
  hasWorktree = false;
  const sections = new PromptSections();
  const ctx = await build(sections);
  expect(ctx).toContain('申告ひな形は作れませんでした');
  expect(ctx).toContain('理由: 作業ツリー（worktree）が無いため実測していない');
  expect(splitIntoSections(ctx, sections.list())).not.toBeNull();
});

test('worktree があって測定に失敗したときは、その理由が入る', async () => {
  runAutomatedVerification.mockRejectedValueOnce(new Error('boom'));
  const ctx = await build();
  expect(ctx).toContain('理由: worktree の実測に失敗した');
});

test('ひな形が文脈に入る', async () => {
  jobAvailable = true;
  const ctx = await build();
  expect(ctx).toContain('\n```json:verify-claim\n');
  expect(ctx).toContain('"runId": "run-1"');
  expect(ctx).not.toContain('申告ひな形は作れませんでした');
});

const patchOf = (name: string) => `diff --git a/${name} b/${name}\n@@ -1 +1 @@\n-old\n+new`;
const threeRecords = () =>
  [
    { filename: 'services/a.ts', status: 'modified', additions: 3, deletions: 2 },
    { filename: 'services/b.ts', status: 'added', additions: 10, deletions: 0 },
    { filename: 'services/c.ts', status: 'deleted', additions: 0, deletions: 7 },
  ].map((r) => ({ ...r, patch: patchOf(r.filename) }));

test('task 2071: the verifier instruction carries no diff body', async () => {
  diffRecords = threeRecords();
  for (const language of ['ja', 'en'] as const) {
    for (const role of ['verifier', 'auto_verifier'] as const) {
      const ctx = await buildViaEntry(language, role);
      expect(ctx).not.toMatch(/^(diff --git|@@)/m);
      // The removed `diffHeader` lines of the role texts.
      expect(ctx).not.toContain('# 変更差分 (git diff)');
      expect(ctx).not.toContain('# Changes (git diff)');
    }
  }
});

test('task 2071: every changed file with its line counts and the merge-base diff', async () => {
  diffRecords = threeRecords();
  const ctx = await buildViaEntry();
  expect(ctx).toContain('## 今回の変更ファイル');
  expect(ctx).toContain('modified\tservices/a.ts (+3/-2)');
  expect(ctx).toContain('added\tservices/b.ts (+10/-0)');
  expect(ctx).toContain('deleted\tservices/c.ts (+0/-7)');
  expect(ctx).toContain('git merge-base HEAD origin/develop');
  expect(ctx).toContain('git diff <SHA>');
  expect(ctx).toContain('## チェックリスト消化状況');
});

test('task 2071: the English instruction lists counts and the merge-base diff', async () => {
  diffRecords = threeRecords();
  const ctx = await buildViaEntry('en');
  expect(ctx).not.toMatch(/^(diff --git|@@)/m);
  expect(ctx).toContain('## Files changed now');
  expect(ctx).toContain('modified\tservices/a.ts (+3/-2)');
  expect(ctx).toContain('git merge-base HEAD origin/develop');
  expect(ctx).toContain('## Checklist status');
});

test('task 2071: no worktree or an empty diff adds no diff section', async () => {
  expect(await build()).not.toContain('## 今回の変更ファイル');
  hasWorktree = false;
  diffRecords = threeRecords();
  expect(await build()).not.toContain('## 今回の変更ファイル');
});

test('task 2071: the measured diff fingerprint is computed from the same records', async () => {
  diffRecords = threeRecords();
  recordVerificationMeasurement.mockClear();
  await build();
  const call = recordVerificationMeasurement.mock.calls.at(-1);
  expect(JSON.stringify(call)).toContain(
    JSON.stringify(`fp:${JSON.stringify(threeRecords())}`).slice(1, -1),
  );
});

test('task 2071: an unreadable diff adds no diff section and the context is still built', async () => {
  diffRecords = threeRecords();
  diffFails = true;
  const ctx = await build();
  expect(ctx).not.toContain('## 今回の変更ファイル');
  expect(ctx).toContain('MEASURED_RESULT');
});
