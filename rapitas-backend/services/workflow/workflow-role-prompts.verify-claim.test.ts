/**
 * workflow-role-prompts.verify-claim.test
 *
 * The verifier prompt (ja/en) teaches the `json:verify-claim` block and states
 * that failure history and RED checks may be written honestly (task 1542).
 */
import { describe, expect, mock, test } from 'bun:test';
import { buildRoleTexts } from './workflow-role-prompts';
import { parseVerifyClaim } from './verify-claim';

const setupPlan = '# テスト用の計画\n\n## 変更予定ファイル\n\nなし';
const passThrough = async (...args: unknown[]) => (args[args.length - 1] as () => unknown)();
mock.module('../../config/database', () => ({
  prisma: { agentSession: { findFirst: async () => null } },
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => setupPlan }));
mock.module('./workflow-researcher-context', () => ({ buildResearcherContext: async () => '' }));
mock.module('./workflow-planner-context', () => ({ buildPlannerContext: async () => '' }));
mock.module('./workflow-implementer-context', () => ({ buildImplementerContext: async () => '' }));
mock.module('./workflow-stage-timing', () => ({ observeWorkflowStage: passThrough }));
mock.module('./workflow-context-snapshot', () => ({ snapshotSection: passThrough }));
mock.module('./workflow-memory-context', () => ({ buildMemoryContext: async () => '' }));
mock.module('./workflow-hypothesis-context', () => ({ buildHypothesisContext: async () => '' }));
mock.module('./phase-critic', () => ({ buildCriticLessonsSection: async () => '' }));
mock.module('./workflow-gate-precision-context', () => ({
  buildGatePrecisionContext: async () => '',
}));
mock.module('./workflow-context-metrics', () => ({ recordContextMetrics: async () => {} }));
mock.module('./learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: async () => '',
}));
mock.module('./verify-round', () => ({ buildVerifyRoundContext: async () => '' }));
mock.module('./verifier-ground-truth', () => ({ buildGroundTruthBlock: async () => '' }));
mock.module('./ci-repair-round/judge-section', () => ({
  loadCiRepairJudgeSection: async () => '',
}));
mock.module('./plan-growth/plan-carve-out', () => ({
  buildCarveOutVerifierSection: async () => '',
}));
mock.module('./github-outage/verify-hold', () => ({ buildOutageVerifierNotice: async () => '' }));

describe.each([
  ['ja', '正直に書いてかまいません', 'RED の確認'],
  ['en', 'honestly write', 'RED checks'],
] as const)('verifier prompt (%s)', (language, honestPhrase, redPhrase) => {
  const text = buildRoleTexts(1542, { title: 'Probe', description: null }, language).verifier
    .instruction;

  test('shows the claim block and its keys', () => {
    expect(text).toContain('json:verify-claim');
    for (const key of ['runId', 'sha', 'overall', 'tests']) expect(text).toContain(key);
  });

  test('the example block is itself a well-formed claim', () => {
    expect(parseVerifyClaim(text).kind).toBe('ok');
  });

  test('names passedCount as the source of tests.passed', () => {
    expect(text).toContain('passedCount');
    expect(text).toContain('errorCount');
  });

  test('teaches the claim shape of a job that proved there was no change', () => {
    for (const part of [
      '`no-change`',
      '`no-change-no-named-tests`',
      '`{"ran":false,"failed":0,"passed":null}`',
      '`ran=false`',
      '`ok=true`',
      '`unverifiable`',
      '`indeterminate`',
      language === 'ja' ? 'この例外を除いて' : 'except for this exception',
    ]) {
      expect(text).toContain(part);
    }
  });

  test('includes the no-change claim guidance in the verifier context', async () => {
    const { buildRoleContext } = await import('./workflow-context-builder');
    const context = await buildRoleContext(
      1781,
      'verifier',
      { title: '修正不要', description: null },
      language,
    );
    expect(context).toContain(setupPlan);
    expect(context).toContain('`no-change-no-named-tests`');
    expect(context).toContain('`{"ran":false,"failed":0,"passed":null}`');
    expect(context).toContain('`indeterminate`');
    expect(context).toContain(language === 'ja' ? 'この例外を除いて' : 'except for this exception');
  });

  test('says failure history and RED checks may be written honestly', () => {
    expect(text).toContain(honestPhrase);
    expect(text).toContain(redPhrase);
  });

  test('RED確認の失敗件数や集計行を隠す指示を含めない', () => {
    const concealCounts =
      language === 'ja'
        ? /数値集計行を本文に書かない|集計行は含めない/
        : /do NOT write numeric summary lines|summary count lines removed/;
    expect(text).not.toMatch(concealCounts);
  });
});
