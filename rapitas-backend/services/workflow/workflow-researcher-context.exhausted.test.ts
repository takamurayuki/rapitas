/**
 * workflow-researcher-context.exhausted.test
 *
 * The researcher prompt carries the exhausted critic reasons under their own heading
 * and mandates the per-criterion table only when the task has explicit criteria.
 */
import { expect, mock, test } from 'bun:test';

const none = async () => '';
let exhaustedText = '';
mock.module('./workflow-stage-timing', () => ({
  observeWorkflowStage: (_t: number, _s: string, fn: () => unknown) => fn(),
}));
mock.module('./workflow-memory-context', () => ({ buildMemoryContext: none }));
mock.module('./workflow-context-snapshot', () => ({
  snapshotSection: (_t: number, _k: string, fn: () => unknown) => fn(),
}));
mock.module('./workflow-hypothesis-context', () => ({ buildHypothesisContext: none }));
mock.module('../memory/playbook/playbook-inject', () => ({ buildPlaybookContext: none }));
mock.module('./report-deliverable/report-body', () => ({ buildReportBodySection: none }));
mock.module('./phase-critic', () => ({
  buildCriticFeedback: none,
  buildCriticLessonsSection: none,
}));
mock.module('./phase-critic/phase-critic-gate.context', () => ({
  buildCriticExhaustedFeedback: async () => exhaustedText,
}));
mock.module('./workflow-context-metrics', () => ({ recordContextMetrics: async () => {} }));
mock.module('./learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: none,
}));

const { buildResearcherContext } = await import('./workflow-researcher-context');

const build = (taskInfo: string, language: 'ja' | 'en' = 'ja') =>
  buildResearcherContext(
    1,
    { title: 't', description: null },
    language,
    'standard',
    taskInfo,
    { instruction: 'I', premiseAudit: 'P', items: 'It', output: 'O' } as Parameters<
      typeof buildResearcherContext
    >[5],
    'Q',
    'STYLE',
  );

test('researcher context includes exhausted section', async () => {
  exhaustedText = '# 調査段階の未解決指摘(批評の上限到達)\n\n- 原因の形が未調査';
  const ctx = await build('INFO');
  expect(ctx).toContain('調査段階の未解決指摘');
  expect(ctx).toContain('- 原因の形が未調査');
  exhaustedText = '';
  expect(await build('INFO')).not.toContain('未解決指摘');
});

test('researcher context mandates criteria table only when criteria exist', async () => {
  exhaustedText = '';
  expect(await build('INFO')).not.toContain('受入条件の充足表');
  expect(await build('INFO\n\n## 明示された受入条件\n1. a')).toContain('受入条件の充足表（必須）');
  expect(await build('INFO\n\n## Explicit acceptance criteria\n1. a', 'en')).toContain(
    'fulfilment table (required)',
  );
});
