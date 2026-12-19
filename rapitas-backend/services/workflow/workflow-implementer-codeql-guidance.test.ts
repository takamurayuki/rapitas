/**
 * workflow-implementer-codeql-guidance.test
 *
 * The implementer prompt of a rapitas task carries the CodeQL pitfalls; a task
 * working in any other repository (or one that cannot be read) does not.
 * Each negative case first asserts the positive one, so it cannot pass on a
 * prompt that never carries the section at all.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

type TaskRow = {
  workingDirectory: string | null;
  theme: { workingDirectory: string | null } | null;
} | null;

let readTask: () => Promise<TaskRow>;

mock.module('../../config/database', () => ({
  prisma: {
    task: { findUnique: async () => readTask() },
    workflowTransition: { findMany: async () => [], findFirst: async () => null },
  },
  ensureDatabaseConnection: async () => {},
}));
mock.module('./workflow-researcher-context', () => ({ buildResearcherContext: async () => '' }));
mock.module('./workflow-planner-context', () => ({ buildPlannerContext: async () => '' }));
mock.module('./workflow-verifier-context', () => ({ buildVerifierContext: async () => '' }));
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

const { buildRoleContext } = await import('./workflow-context-builder');
const { PromptSections, splitIntoSections } = await import('./resume-prompt/prompt-sections');

const RULES = [
  'js/incomplete-sanitization',
  'js/incomplete-multi-character-sanitization',
  'js/file-system-race',
  'js/insecure-temporary-file',
  'js/http-to-file-access',
  'js/regex/missing-regexp-anchor',
];

const INSIDE = import.meta.dir;
const outside = await mkdtemp(path.join(os.tmpdir(), 'codeql-guidance-'));
afterAll(() => rm(outside, { recursive: true, force: true }));

const taskRow = (own: string | null, theme: string | null) => async () => ({
  workingDirectory: own,
  theme: { workingDirectory: theme },
});

const build = (language: 'ja' | 'en' = 'ja', sections?: InstanceType<typeof PromptSections>) =>
  buildRoleContext(
    2067,
    'implementer',
    { title: 'feature', description: null },
    language,
    'standard',
    sections,
  );

const presentRules = async () => {
  const ctx = await build();
  return RULES.filter((rule) => ctx.includes(rule));
};

const loadSection = async (language: 'ja' | 'en') => {
  const { buildCodeqlGuidanceSection } = await import('./workflow-implementer-codeql-guidance');
  return buildCodeqlGuidanceSection(2067, language);
};

beforeEach(() => {
  readTask = taskRow(null, null);
});

describe('CodeQL guidance in the implementer prompt', () => {
  test('rapitas の実装役の指示に6規則が入る', async () => {
    readTask = taskRow(INSIDE, null);
    expect(await presentRules()).toEqual(RULES);
  });

  test('作業場所が空なら節が入る', async () => {
    expect(await presentRules()).toEqual(RULES);
  });

  test('rapitas 配下なら節が入る', async () => {
    readTask = taskRow(null, INSIDE);
    expect(await presentRules()).toEqual(RULES);
  });

  test('rapitas 以外には規則名が入らない', async () => {
    expect(await presentRules()).toEqual(RULES);
    readTask = taskRow(outside, null);
    expect(await presentRules()).toEqual([]);
  });

  test('空白のタスク作業場所はテーマに落ちる', async () => {
    readTask = taskRow('   ', INSIDE);
    expect(await presentRules()).toEqual(RULES);
    readTask = taskRow('   ', outside);
    expect(await presentRules()).toEqual([]);
  });

  test('タスクの作業場所が優先される', async () => {
    readTask = taskRow(INSIDE, outside);
    expect(await presentRules()).toEqual(RULES);
    readTask = taskRow(outside, INSIDE);
    expect(await presentRules()).toEqual([]);
  });

  test('読めないときは節を省いて組み立てる', async () => {
    expect(await presentRules()).toEqual(RULES);
    readTask = async () => {
      throw new Error('db down');
    };
    expect(await presentRules()).toEqual([]);
    expect(await build()).toContain('# 本番の入口');
    readTask = async () => null;
    expect(await presentRules()).toEqual([]);
  });

  test('節は20行以内', async () => {
    for (const language of ['ja', 'en'] as const) {
      const section = await loadSection(language);
      for (const rule of RULES) expect(section).toContain(rule);
      expect(section.split('\n').length).toBeLessThanOrEqual(20);
    }
  });

  test('抑え込む書き方を勧めない', async () => {
    for (const language of ['ja', 'en'] as const) {
      const section = await loadSection(language);
      expect(section).toContain('js/file-system-race');
      expect(section).not.toMatch(/lgtm|codeql\[|suppress|disable|抑止|抑え込|無効化/i);
    }
  });

  test('codeqlGuidance が1回だけ登録される', async () => {
    const sections = new PromptSections();
    const ctx = await build('ja', sections);
    expect(sections.list().filter((s) => s.key === 'codeqlGuidance')).toHaveLength(1);
    expect(splitIntoSections(ctx, sections.list())).not.toBeNull();
  });
});
