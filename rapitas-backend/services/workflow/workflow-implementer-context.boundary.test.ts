/**
 * workflow-implementer-context.boundary.test
 *
 * The implementer prompt carries the plan's `## 境界条件` rows with the duty to
 * write a test and confirm RED per row; a plan without a table still builds.
 */
import { describe, expect, mock, test } from 'bun:test';

const files: Record<string, string | undefined> = {};
mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: async (_taskId: number, fileType: string) => files[fileType] ?? null,
}));
mock.module('../../config/database', () => ({
  prisma: { workflowTransition: { findFirst: async () => null } },
  ensureDatabaseConnection: async () => {},
}));
mock.module('./workflow-stage-timing', () => ({
  observeWorkflowStage: async (_t: number, _s: string, run: () => unknown) => run(),
}));
mock.module('./workflow-memory-context', () => ({ buildMemoryContext: async () => '' }));
mock.module('./workflow-pitfall-context', () => ({ buildKnownPitfallsSection: async () => '' }));
mock.module('./workflow-hypothesis-context', () => ({ buildHypothesisContext: async () => '' }));
mock.module('./workflow-case-context', () => ({ buildCaseContext: async () => '' }));
mock.module('./workflow-goal-anchor', () => ({ buildGoalAnchor: async () => '' }));
mock.module('./workflow-context-metrics', () => ({ recordContextMetrics: async () => {} }));
mock.module('./workflow-context-snapshot', () => ({
  snapshotSection: async (_t: number, _k: string, build: () => Promise<string>) => build(),
}));
mock.module('./learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: async () => '',
}));
mock.module('./phase-critic', () => ({ buildCriticLessonsSection: async () => '' }));
mock.module('./self-check/self-check-record', () => ({
  buildSelfCheckHoldSection: async () => '',
}));
mock.module('./plan-question-block-record', () => ({
  buildPlanQuestionBlockSection: async () => '',
}));
mock.module('../self-improvement/review-viewpoints', () => ({
  withReviewViewpoints: async (_t: number, constraints: string) => constraints,
}));

const { buildImplementerContext } = await import('./workflow-implementer-context');

const texts = {
  leadWithPlan: 'LEAD',
  leadNoPlan: 'LEAD',
  constraints: 'CONSTRAINTS',
  researchHeader: 'R',
  planHeader: 'P',
  reviewHeader: 'Q',
};

const build = (language = 'ja') =>
  buildImplementerContext(
    1825,
    { title: 'feature', description: null },
    language,
    'standard',
    'TASK_INFO',
    texts as never,
    'QF',
    'STYLE',
  );

const TABLE = `## 境界条件
| 入力や状況 | 期待する振る舞い | 確かめるテストの名前 |
| --- | --- | --- |
| 空の入力 | 例外にしない | handles empty input |
`;

describe('buildImplementerContext boundary section', () => {
  test('lists the rows and asks for a test and RED per row', async () => {
    files.plan = `# 計画\n\n${TABLE}`;
    const ctx = await build();
    expect(ctx).toContain('空の入力');
    expect(ctx).toContain('handles empty input');
    expect(ctx).toContain('行ごとにテスト');
    expect(ctx).toContain('RED');
  });

  test('implementer prompt notes missing table and does not throw', async () => {
    files.plan = '# 計画\n\n本文';
    expect(await build()).toContain('境界条件の表が無い');
    expect(await build('en')).toContain('no boundary table');
    delete files.plan;
    expect(await build()).toContain('境界条件の表が無い');
  });
});
