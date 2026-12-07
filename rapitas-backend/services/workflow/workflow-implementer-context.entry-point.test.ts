/**
 * workflow-implementer-context.entry-point.test
 *
 * The implementer prompt carries the plan's `## 本番の入口` rows with the duty to
 * write at least one entry-point test and confirm RED; a plan without the table
 * (or null) still builds.
 */
import { describe, expect, mock, test } from 'bun:test';

const files: Record<string, string | undefined> = {};
mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: async (_taskId: number, fileType: string) => files[fileType] ?? null,
}));
mock.module('../../config/database', () => ({
  prisma: {},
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
    1826,
    { title: 'feature', description: null },
    language,
    'standard',
    'TASK_INFO',
    texts as never,
    'QF',
    'STYLE',
  );

const TABLE = `## 本番の入口
| 部品 | 本番の入口 | 確かめるテストの名前 |
| --- | --- | --- |
| foo() | routes/x.ts POST /x | foo reached via POST /x |
`;

describe('implementer prompt entry-point section', () => {
  test('plan with the table: rows and the entry-point test + RED duty', async () => {
    files.plan = `# 計画\n\n${TABLE}`;
    const ctx = await build();
    expect(ctx).toContain('foo() ← routes/x.ts POST /x');
    expect(ctx).toContain('foo reached via POST /x');
    expect(ctx).toContain('入口から呼んで部品の効果が出ることを確かめるテストを最低1つ');
    expect(ctx).toContain('RED');
    expect(await build('en')).toContain('through the production entry below');
  });

  test('plan without the table still builds and tells the implementer to find the entry', async () => {
    for (const plan of [undefined, '', '# 計画\n本文', '## 本番の入口\n本文だけ']) {
      files.plan = plan;
      const ctx = await build();
      expect(ctx).toContain('# 本番の入口');
      expect(ctx).toContain('最低1つ書いて RED');
    }
  });
});
