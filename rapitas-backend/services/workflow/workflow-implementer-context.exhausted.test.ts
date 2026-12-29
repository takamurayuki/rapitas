/**
 * workflow-implementer-context.exhausted.test
 *
 * Plan issues the critic left unresolved at its retry limit reach the
 * implementer (task 2308); without them the prompt is unchanged.
 */
import { describe, expect, mock, test, beforeEach } from 'bun:test';

let exhausted: { metadata: string; createdAt: Date } | null = null;
let replanned = false;
let lookupFails = false;
mock.module('../../config/database', () => ({
  prisma: {
    workflowTransition: {
      findFirst: async (a: { where: { cause: string } }) => {
        // Only the reads of this section fail: other sections share the table.
        if (lookupFails && a.where.cause === 'plan_critic_exhausted') throw new Error('db down');
        if (a.where.cause === 'plan_critic_exhausted') return exhausted;
        if (a.where.cause === 'phase_completed:planner') return replanned ? { id: 1 } : null;
        return null;
      },
    },
  },
  ensureDatabaseConnection: async () => {},
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => null }));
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
const build = (language: 'ja' | 'en' = 'ja') =>
  buildImplementerContext(
    2308,
    { title: 'feature', description: null },
    language,
    'standard',
    'TASK_INFO',
    texts as never,
    'QF',
    'STYLE',
  );
const row = (reasons: unknown) => ({
  metadata: JSON.stringify({ reasons }),
  createdAt: new Date('2026-12-24T17:53:50Z'),
});

beforeEach(() => {
  exhausted = null;
  replanned = false;
  lookupFails = false;
});

describe('buildImplementerContext unresolved plan issues', () => {
  test('includes unresolved plan issues', async () => {
    exhausted = row(['段7の分母が未定義']);
    const ja = await build();
    expect(ja).toContain('計画段階の未解決指摘');
    expect(ja).toContain('段7の分母が未定義');
    expect(await build('en')).toContain('Unresolved plan-stage issues');
  });

  test.each([
    ['no record', () => {}],
    ['empty reasons', () => void (exhausted = row([]))],
    [
      'replanned since',
      () => {
        exhausted = row(['古い指摘']);
        replanned = true;
      },
    ],
    [
      'lookup failed',
      () => {
        exhausted = row(['古い指摘']);
        lookupFails = true;
      },
    ],
  ])('adds no section without an open exhaustion (%s)', async (_name, arrange) => {
    arrange();
    const ctx = await build();
    expect(ctx).not.toContain('未解決指摘');
    expect(ctx).not.toContain('古い指摘');
  });
});
