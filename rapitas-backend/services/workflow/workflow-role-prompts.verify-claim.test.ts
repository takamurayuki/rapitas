/**
 * workflow-role-prompts.verify-claim.test
 *
 * The verifier prompt (ja/en) teaches the `json:verify-claim` block and states
 * that failure history and RED checks may be written honestly (task 1542).
 */
import { describe, expect, mock, test } from 'bun:test';
import { buildRoleTexts } from './workflow-role-prompts';
import { parseVerifyClaim } from './verify-claim';
import { buildRepairFeedbackBlock } from './verify-repair-feedback-content';

const setupPlan = '# テスト用の計画\n\n## 変更予定ファイル\n\nなし';
const passThrough = async (...args: unknown[]) => (args[args.length - 1] as () => unknown)();
mock.module('../../config/database', () => ({
  prisma: {
    agentSession: { findFirst: async () => null },
    workflowTransition: { findFirst: async () => null },
  },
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

  test('claimTemplate を貼り、criteria の status の語と unverifiable の理由を述べる', () => {
    for (const part of [
      '`claimTemplate`',
      '`claimTemplateReason`',
      '`met` / `unmet` / `unverifiable`',
      '`json:verify-criteria`',
      language === 'ja'
        ? '`unverifiable` は `evidence` に理由'
        : '`unverifiable` requires a reason in `evidence`',
      language === 'ja'
        ? '`unmet` が1件でもあれば `overall` は `failure`'
        : 'any `unmet` row requires `overall` to be `failure`',
    ]) {
      expect(text).toContain(part);
    }
    const parsed = parseVerifyClaim(text);
    expect(parsed.kind === 'ok' && parsed.claim.criteria).toMatchObject([
      { index: 1, status: 'met' },
    ]);
  });

  test('検証担当の文脈に claimTemplate の案内が入る', async () => {
    const { buildRoleContext } = await import('./workflow-context-builder');
    const context = await buildRoleContext(
      1798,
      'verifier',
      { title: '申告', description: null },
      language,
    );
    expect(context).toContain('`claimTemplate`');
  });

  const forbidPhrase = language === 'ja' ? 'で埋めないでください' : 'by string replacement';
  const symbolsPhrase =
    language === 'ja'
      ? "`$'`、`` $` ``、`$&` が特殊記号として展開され"
      : "`$'`, `` $` `` and `$&` inside `evidence`";

  test('ひな形を置換で埋めず JSON として組み立てることを述べる', () => {
    for (const part of [
      '`String.replace`',
      '`-replace`',
      forbidPhrase,
      language === 'ja' ? 'JSON として書き出します' : 'serialize it as JSON',
      symbolsPhrase,
    ]) {
      expect(text).toContain(part);
    }
  });

  test('検証担当の文脈に置換で埋めない指示が記号のまま入る', async () => {
    const { buildRoleContext } = await import('./workflow-context-builder');
    const context = await buildRoleContext(
      1898,
      'verifier',
      { title: '置換', description: null },
      language,
    );
    expect(context).toContain(forbidPhrase);
    expect(context).toContain(symbolsPhrase);
  });

  test('掲載した読み取りコマンドがフックを通る', () => {
    const { classify } = require('../../../scripts/primary-guard-hook.cjs') as {
      classify: (command: string, ctx: Record<string, string>) => string | null;
    };
    const ctx = {
      primaryRoot: 'C:/Projects/rapitas',
      cwd: 'C:/Projects/rapitas/.worktrees/task-1',
      guardRepoRoot: 'c:/projects/rapitas',
    };
    // Read the command out of the shipped text so the hook judges what agents are told to run.
    const commands = [...text.matchAll(/`(curl -s --max-time 110 [^`]*\| jq -r '[^`]*')`/g)].map(
      (m) => m[1] as string,
    );
    expect(commands).toHaveLength(1);
    const command = commands[0]!.replace('<pollUrl>', '/workflow/tasks/1/run-verification/abc');
    expect(classify(command, ctx)).toBeNull();
  });

  test('検証担当の文脈に応答を読むコマンドが入る', async () => {
    const { buildRoleContext } = await import('./workflow-context-builder');
    const context = await buildRoleContext(
      2289,
      'verifier',
      { title: '応答の読み取り', description: null },
      language,
    );
    expect(context).toContain('?waitSeconds=90" | jq -r ');
    expect(context).toContain('Bash');
    expect(context).toContain('},.claimTemplate');
  });

  test('役割の文脈に recurse の案内が入る', async () => {
    const { buildRoleContext } = await import('./workflow-context-builder');
    const context = await buildRoleContext(
      2289,
      'verifier',
      { title: 'recurse', description: null },
      language,
    );
    expect(context).toContain('`recurse`');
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

// Pins the contract between the verifier prompt and the repair-feedback extractor: a
// deliberate RED written under the taught heading must not come back as a failure (task 2269).
describe.each([
  ['ja', '### 意図的RED', '### 復元後の結果'],
  ['en', '### Intentional RED', '### Restored results'],
] as const)('intentional RED heading (%s)', (language, redHeading, nextHeading) => {
  const text = buildRoleTexts(2269, { title: 'Probe', description: null }, language).verifier
    .instruction;
  const redBlock = [redHeading, '(fail) floor check', '  at scripts/red.test.ts:12'];
  const realBlock = [nextHeading, '(fail) current check', '  at scripts/real.test.ts:34'];
  const feedback = (blocks: string[][]) =>
    buildRepairFeedbackBlock('failed', 1, blocks.flat().join('\n'));

  test('指示の見出しで書いた意図的REDは列挙せず本当の失敗は残す', () => {
    expect(text).toContain(`\`${redHeading}\``);
    expect(text).toContain(`\`${nextHeading}\``);
    const block = feedback([redBlock, realBlock]);
    expect(block).not.toContain('red.test.ts');
    expect(block).toContain('Failed test: scripts/real.test.ts:34');
  });

  test('本当の失敗が意図的REDより前にあっても残す', () => {
    expect(text).toContain(`\`${redHeading}\``);
    const block = feedback([realBlock, redBlock]);
    expect(block).not.toContain('red.test.ts');
    expect(block).toContain('Failed test: scripts/real.test.ts:34');
  });

  test('検証担当の文脈に意図的REDの見出しが入る', async () => {
    const { buildRoleContext } = await import('./workflow-context-builder');
    const context = await buildRoleContext(
      2269,
      'verifier',
      { title: '差し戻し', description: null },
      language,
    );
    expect(context).toContain(`\`${redHeading}\``);
  });
});

// Goes through buildFullInstruction so that dropping the call, or its return value, fails here.
test.each([
  ['既定', {}],
  ['enforceWorkflow=false', { enforceWorkflow: false }],
  ['lightweight', { workflowMode: 'lightweight' }],
] as const)('ワークフロー無効モードの指示にも置換で埋めない指示が入る (%s)', async (_, options) => {
  const { buildFullInstruction } =
    await import('../../routes/agents/execution/shared/instruction-builder');
  const instruction = buildFullInstruction({
    taskTitle: '置換',
    taskId: 1898,
    workflowDisabled: true,
    ...options,
  });
  expect(instruction).toContain('で埋めないでください');
  expect(instruction).toContain("`$'`、`` $` ``、`$&` が特殊記号として展開され");
  expect(instruction).toContain('?waitSeconds=90" | jq -r ');
});
