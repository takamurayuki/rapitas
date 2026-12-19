/**
 * screen-mock-result-context.test
 *
 * The production entry of the fix reason (#1919): buildImplementerContext puts the person's
 * reason for 「直してほしい」 into the implementer's prompt, and only until the next ask. The
 * verifier is told the agreed screenshot path through the same section.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { createResultDb } from './screen-mock-result.test-helpers';

let db = createResultDb();
mock.module('../workflow-file-utils', () => ({ readWorkflowFile: async () => null }));
mock.module('../workflow-memory-context', () => ({ buildMemoryContext: async () => '' }));
mock.module('../workflow-pitfall-context', () => ({ buildKnownPitfallsSection: async () => '' }));
mock.module('../workflow-hypothesis-context', () => ({ buildHypothesisContext: async () => '' }));
mock.module('../workflow-case-context', () => ({ buildCaseContext: async () => '' }));
mock.module('../workflow-goal-anchor', () => ({ buildGoalAnchor: async () => '' }));
mock.module('../workflow-context-metrics', () => ({ recordContextMetrics: async () => {} }));
mock.module('../workflow-context-snapshot', () => ({
  snapshotSection: async (_t: number, _k: string, build: () => Promise<string>) => build(),
}));
mock.module('../learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: async () => '',
}));
mock.module('../phase-critic', () => ({ buildCriticLessonsSection: async () => '' }));
mock.module('../../../config/database', () => ({
  prisma: {
    workflowTransition: {
      get findFirst() {
        return db.prisma.workflowTransition.findFirst;
      },
      findMany: async () => [],
    },
  },
  ensureDatabaseConnection: async () => {},
}));

const { buildImplementerContext } = await import('../workflow-implementer-context');
const { formatChosenMockSection } = await import('./screen-mock-context');
const { RESULT_SCREENSHOT_PATH } = await import('./screen-mock-question');

const texts = { leadWithPlan: 'LEAD', leadNoPlan: 'LEAD', constraints: 'C' };
const build = (language: 'ja' | 'en' = 'ja') =>
  buildImplementerContext(
    1919,
    { title: '画面', description: null },
    language,
    'lightweight',
    'INFO',
    texts as never,
    'Q',
    'S',
  );
const row = (cause: string, metadata: object = {}) =>
  db.prisma.workflowTransition.create({
    data: {
      taskId: 1919,
      fromStatus: 'a',
      toStatus: 'b',
      actor: 'user',
      cause,
      metadata: JSON.stringify(metadata),
    },
  });

beforeEach(() => {
  db = createResultDb();
});

describe('implementer prompt includes the fix reason', () => {
  it('implementer prompt includes the fix reason, in both languages, until the next ask', async () => {
    expect(await build()).not.toContain('ボタンが右にない');
    await row('screen_result_fix', { reason: 'ボタンが右にない' });
    expect(await build('ja')).toContain('ボタンが右にない');
    expect(await build('en')).toContain('ボタンが右にない');
    // The next ask is newer than the fix: the old reason is no longer the instruction.
    await row('screen_result_question');
    expect(await build()).not.toContain('ボタンが右にない');
  });

  it('adds nothing for a task with no chosen mock and no fix', async () => {
    db = createResultDb({ chosenMock: false });
    expect(await build()).not.toContain('前回の出来上がりへの指摘');
  });

  it('includes the fix reason of a result check without a mock (#2056)', async () => {
    db = createResultDb({ chosenMock: false });
    await row('screen_result_fix', { reason: '直す点あり' });
    expect(await build()).toContain('直す点あり');
    expect(await build()).not.toContain('人が選んだ画面の案');
  });
});

describe('verifier prompt names the screenshot path', () => {
  it('verifier prompt names the screenshot path in both languages', () => {
    const mock1 = { round: 1, mockId: 'mock-1', summary: '案', html: '<p>x</p>' };
    for (const language of ['ja', 'en'] as const) {
      expect(formatChosenMockSection(mock1, 'verifier', language)).toContain(
        RESULT_SCREENSHOT_PATH,
      );
      expect(formatChosenMockSection(mock1, 'planner', language)).not.toContain(
        RESULT_SCREENSHOT_PATH,
      );
    }
  });
});
