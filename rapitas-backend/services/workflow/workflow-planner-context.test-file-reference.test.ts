/**
 * workflow-planner-context.test-file-reference.test
 *
 * The planner prompt tells the planner to name test files without a line range,
 * because the test gate reads a backticked test file as a test to run.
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
const { scanNamedTests } = await import('../agents/verification/named-tests');

const build = (language: string) =>
  buildPlannerContext(
    1996,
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

test('planner prompt forbids a line range on a backticked test file, in ja and en', async () => {
  const ja = await build('ja');
  expect(ja).toContain('テストファイルに行番号や行の範囲を付けない');
  expect(ja).toContain('`src/validate.test.ts` の 70〜75 行');
  const en = await build('en');
  expect(en).toContain('Never attach a line number or a line range to a test file');
  expect(en).toContain('`src/validate.test.ts`, lines 70-75');
});

// The instruction exists because of this: the gate takes the ranged form as an
// unresolvable name and starts no test (tasks 1946, 1993 and 1996, all 2026-12-18).
test('the form the prompt forbids is rejected by the gate, the form it recommends is not', () => {
  const ranged = scanNamedTests(['根拠は `src/validate.test.ts:70-75` にある']);
  expect(ranged.rejected).toContain('src/validate.test.ts:70-75');
  const plain = scanNamedTests(['根拠は `src/validate.test.ts` の 70〜75 行にある']);
  expect(plain.rejected).toEqual([]);
  expect(plain.names).toContain('src/validate.test.ts');
});
