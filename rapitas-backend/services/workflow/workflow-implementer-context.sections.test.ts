/**
 * workflow-implementer-context.sections.test
 *
 * Task 1779: the implementer context registers its parts so a resumed session
 * can be sent only what changed. The registered parts must split the real
 * output, or every resume silently falls back to the full body.
 */
import { describe, expect, mock, test } from 'bun:test';

const files: Record<string, string> = {
  plan: '# 実装計画\nPLAN_BODY',
  question: '## 回答\nQUESTION_BODY',
  research: '# 調査\nRESEARCH_BODY',
  verify: '# 差し戻し\nVERIFY_BODY',
};
mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: async (_taskId: number, fileType: string) => files[fileType] ?? null,
}));
// No real database: importing the assembler must not open a connection.
mock.module('../../config/database', () => ({
  prisma: { workflowTransition: { findFirst: async () => null } },
  ensureDatabaseConnection: async () => {},
}));
mock.module('./workflow-stage-timing', () => ({
  observeWorkflowStage: async (_t: number, _s: string, run: () => unknown) => run(),
}));
mock.module('./workflow-memory-context', () => ({ buildMemoryContext: async () => 'MEMORY' }));
mock.module('./workflow-pitfall-context', () => ({ buildKnownPitfallsSection: async () => '' }));
mock.module('./workflow-hypothesis-context', () => ({ buildHypothesisContext: async () => '' }));
mock.module('./workflow-case-context', () => ({ buildCaseContext: async () => '' }));
mock.module('./workflow-goal-anchor', () => ({ buildGoalAnchor: async () => 'GOAL_ANCHOR' }));
mock.module('./workflow-context-metrics', () => ({ recordContextMetrics: async () => {} }));
mock.module('./workflow-context-snapshot', () => ({
  snapshotSection: async (_t: number, _k: string, build: () => Promise<string>) => build(),
}));
mock.module('./learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: async () => '',
}));
mock.module('./phase-critic', () => ({ buildCriticLessonsSection: async () => '' }));
mock.module('./self-check/self-check-record', () => ({
  buildSelfCheckHoldSection: async () => 'SELF_CHECK_HOLD',
}));
mock.module('./plan-question-block-record', () => ({
  buildPlanQuestionBlockSection: async () => '\n\nQUESTION_BLOCK',
}));
mock.module('../self-improvement/review-viewpoints', () => ({
  withReviewViewpoints: async (_t: number, constraints: string) => constraints,
}));

const { buildImplementerContext } = await import('./workflow-implementer-context');
const { PromptSections, splitIntoSections } = await import('./resume-prompt/prompt-sections');

const texts = {
  leadWithPlan: 'LEAD',
  leadNoPlan: 'LEAD',
  constraints: 'CONSTRAINTS',
  researchHeader: 'R',
  planHeader: 'P',
  reviewHeader: 'Q',
};

describe('buildImplementerContext — registered parts', () => {
  // The usual bounce: feedback appears that the first run did not have. If its
  // heading stayed in the scaffold, every fixed instruction would be re-sent.
  test('parts that appear on a bounce leave the scaffold unchanged', async () => {
    const scaffoldOf = async () => {
      const sections = new PromptSections();
      const ctx = await buildImplementerContext(
        987654321,
        { title: 'feature', description: null },
        'ja',
        'standard',
        'TASK_INFO',
        texts as never,
        'QF',
        'STYLE',
        sections,
      );
      return splitIntoSections(ctx, sections.list())!.at(-1)!.text;
    };
    const saved = { ...files };
    try {
      delete files.verify;
      delete files.question;
      const first = await scaffoldOf();
      Object.assign(files, saved);
      expect(await scaffoldOf()).toBe(first);
    } finally {
      Object.assign(files, saved);
    }
  });

  test('registers the parts without changing the output, with feedback always sent', async () => {
    const build = (sections?: InstanceType<typeof PromptSections>) =>
      buildImplementerContext(
        987654321,
        { title: 'feature', description: null },
        'ja',
        'standard',
        'TASK_INFO',
        texts as never,
        'QF',
        'STYLE',
        sections,
      );
    const sections = new PromptSections();
    const ctx = await build(sections);
    expect(ctx).toBe(await build());

    const list = sections.list();
    const byKey = new Map(list.map((s) => [s.key, s]));
    for (const [key, marker] of [
      ['taskInfo', 'TASK_INFO'],
      ['goalAnchor', 'GOAL_ANCHOR'],
      ['memory', 'MEMORY'],
      ['research', 'RESEARCH_BODY'],
      ['plan', 'PLAN_BODY'],
      ['question', 'QUESTION_BODY'],
      ['verifyFeedback', 'VERIFY_BODY'],
      ['selfCheckHold', 'SELF_CHECK_HOLD'],
      ['planQuestionBlock', 'QUESTION_BLOCK'],
      ['constraints', 'CONSTRAINTS'],
    ] as const) {
      expect(byKey.get(key)?.text).toContain(marker);
    }
    const always = list.filter((s) => s.policy === 'always').map((s) => s.key);
    expect(always).toEqual(['verifyFeedback', 'selfCheckHold', 'planQuestionBlock']);
    expect(splitIntoSections(ctx, list)).not.toBeNull();
  });
});
