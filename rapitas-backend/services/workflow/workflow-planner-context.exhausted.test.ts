/**
 * workflow-planner-context.exhausted.test
 *
 * The planner prompt carries research-stage exhausted critic reasons under a heading
 * separate from the plan's own critic feedback.
 */
import { expect, mock, test } from 'bun:test';

const none = async () => '';
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
let exhaustedText = '';
let phaseAsked = '';
mock.module('../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../config/database', () => ({
  prisma: { workflowTransition: { findFirst: async () => null } },
}));
mock.module('./workflow-stage-timing', () => ({
  observeWorkflowStage: (_t: number, _s: string, fn: () => unknown) => fn(),
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => null }));
mock.module('./workflow-memory-context', () => ({ buildMemoryContext: none }));
mock.module('./workflow-context-snapshot', () => ({
  snapshotSection: (_t: number, _k: string, fn: () => unknown) => fn(),
}));
mock.module('./workflow-rejected-plan-context', () => ({ buildRejectedPlanContext: none }));
mock.module('./workflow-case-context', () => ({ buildCaseContext: none }));
mock.module('../memory/playbook/playbook-inject', () => ({ buildPlaybookContext: none }));
mock.module('./phase-critic', () => ({
  buildCriticFeedback: async () =>
    '# 批評ゲートの指摘（前回は不合格 — 必ず対応すること）\n\n- plan指摘',
  buildCriticLessonsSection: none,
}));
mock.module('./phase-critic/phase-critic-gate.context', () => ({
  buildCriticExhaustedFeedback: async (_t: number, phase: string) => {
    phaseAsked = phase;
    return exhaustedText;
  },
}));
mock.module('./subtask-split-policy', () => ({ buildSubtaskSplitDirective: () => '' }));
mock.module('./workflow-context-metrics', () => ({ recordContextMetrics: async () => {} }));
mock.module('./learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: none,
}));
mock.module('./requirement-replan-context', () => ({ buildRequirementReplanContext: none }));
mock.module('./workflow-gate-precision-context', () => ({ buildGatePrecisionContext: none }));
mock.module('./workflow-review-replan-context', () => ({ buildReviewReplanContext: none }));

const { buildPlannerContext } = await import('./workflow-planner-context');

const build = () =>
  buildPlannerContext(
    1,
    { title: 't', description: null },
    'ja',
    'standard',
    'TASK_INFO',
    { researchHeader: 'R', instruction: 'I', premortem: 'P', selfContainment: 'S' } as Parameters<
      typeof buildPlannerContext
    >[5],
    'Q',
    'STYLE',
  );

test('planner context includes research exhausted section under separate heading', async () => {
  exhaustedText = '# 調査段階の未解決指摘(批評の上限到達)\n\n- 調査の指摘';
  const ctx = await build();
  expect(phaseAsked).toBe('research');
  expect(ctx).toContain('# 調査段階の未解決指摘(批評の上限到達)');
  expect(ctx).toContain('- 調査の指摘');
  expect(ctx).toContain('- plan指摘');
  expect(ctx.indexOf('批評ゲートの指摘')).toBeLessThan(ctx.indexOf('調査段階の未解決指摘'));
});

test('planner context adds nothing when no exhausted reasons exist', async () => {
  exhaustedText = '';
  expect(await build()).not.toContain('未解決指摘');
});
