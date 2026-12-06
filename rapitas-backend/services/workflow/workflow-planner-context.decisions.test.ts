/**
 * workflow-planner-context.decisions.test
 *
 * The operator's decisions reach the planner as constraints, also after a critic
 * bounce deleted plan.md (which silences the revision section).
 */
import { describe, expect, mock, test } from 'bun:test';
import { createFakeDb } from './plan-decision/plan-decision-test-db';

const db = createFakeDb();
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
const none = async () => '';
mock.module('../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../config/database', () => ({ prisma: db.prisma }));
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

const build = () =>
  buildPlannerContext(
    1,
    { title: 't', description: null },
    'ja',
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

describe('buildPlannerContext: operator decisions', () => {
  test('includes decision section, answer and revision with no plan row', async () => {
    db.reset();
    db.add({
      cause: 'question_resolved',
      metadata: JSON.stringify({ operatorAnswer: { answer: '保存先は DB にする' } }),
    });
    db.add({
      cause: 'plan_revision_requested',
      metadata: JSON.stringify({ instruction: '通知は出さない', source: 'ユーザー' }),
    });

    const ctx = await build();

    expect(ctx).toContain('却下できない制約');
    expect(ctx).toContain('runner が CAS で');
    expect(ctx).toContain('保存先は DB にする');
    expect(ctx).toContain('通知は出さない');
  });

  test('adds nothing when the operator decided nothing', async () => {
    db.reset();
    db.state.task.description = '掃除が二重に走る。';
    expect(await build()).not.toContain('却下できない制約');
  });

  test('carries the boundary-conditions table directive', async () => {
    db.reset();
    const ctx = await build();
    expect(ctx).toContain('## 境界条件');
    expect(ctx).toContain('確かめるテストの名前');
    expect(ctx).toContain('上限と下限ちょうど');
    expect(ctx).toContain('該当なし（理由）');
  });
});
