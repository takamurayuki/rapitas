/**
 * workflow-planner-context.entry-point.test
 *
 * The planner prompt tells the planner how to write the `## 本番の入口` table
 * (component / entry point / test name), for ja and en.
 */
import { expect, mock, test } from 'bun:test';

const none = async () => '';
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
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
  buildCriticFeedback: none,
  buildCriticLessonsSection: none,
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

const build = (language: string) =>
  buildPlannerContext(
    1826,
    { title: 't', description: null },
    language,
    'standard',
    'TASK_INFO',
    {
      researchHeader: 'R',
      instruction: 'I',
      premortem: 'P',
      selfContainment: 'S',
    } as Parameters<typeof buildPlannerContext>[5],
    'Q',
    'STYLE',
  );

test('planner prompt carries the entry-point table instruction in ja and en', async () => {
  for (const language of ['ja', 'en']) {
    const ctx = await build(language);
    expect(ctx).toContain('## 本番の入口');
    expect(ctx).toContain('| 部品 | 本番の入口 | 確かめるテストの名前 |');
  }
  expect(await build('ja')).toContain('部品の単体テストとは別');
});
