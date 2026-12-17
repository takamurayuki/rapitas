/**
 * plan-auto-approve.held-entrance.test
 *
 * Task 1918: the production entrance `maybeAutoApprovePlan` must keep a plan that
 * contradicts a decision an operator answer replaced (D1 overridden by D2) out of
 * auto-approval. Calls only maybeAutoApprove so that cutting the
 * evaluatePlanDecisions call in plan-auto-approve.ts fails on behaviour.
 * Calling evaluatePlanDecisions directly would not notice that cut.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';
import { createFakeDb } from './plan-decision/plan-decision-test-db';

const db = createFakeDb();
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
mock.module('../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../config/database', () => ({ prisma: db.prisma }));

let aiReply = '{"conflicts": []}';
const sendAIMessage = mock(async () => ({ content: aiReply, tokensUsed: 1 }));
mock.module('../../utils/ai-client', () => aiClientStub({ sendAIMessage }));

mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: async () => null,
  writeWorkflowFile: async (_taskId: number, _type: string, content: string) => content,
}));
mock.module('../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => null,
}));
mock.module('./plan-approval-queue-sync', () => ({
  syncAfterPlanApprovalAndNotifyTheme: async () => ({ released: 0 }),
}));
// The growth gate has its own tests in plan-growth/.
mock.module('./plan-growth/plan-growth-gate', () => ({
  PLAN_GROWTH_HOLD_CAUSE: 'plan_growth_hold',
  MAX_CARVE_OUTS: 2,
  evaluatePlanGrowth: async () => ({ verdict: 'pass', content: null }),
}));
mock.module('../memory/decision-journal', () => ({ recordPlanDecision: async () => {} }));

const { maybeAutoApprovePlan } = await import('./plan-auto-approve');

const REPLACING_ANSWER = 'runner は CAS をやめ、状態を読むだけにして掃除を実行する';
const PLAN_QUOTE = 'runner は状態を読むだけにして掃除を実行する';

const approve = () => maybeAutoApprovePlan(1, 'ja', { autoAdvance: false });
const causes = () => db.state.transitions.map((t) => t.cause);

/** Adds an operator answer; it becomes D2, after the description's D1. */
function answerReplacingD1(): void {
  db.add({
    cause: 'question_resolved',
    metadata: JSON.stringify({
      operatorAnswer: { answer: REPLACING_ANSWER, questionExcerpt: 'claim 方式を変えるか' },
    }),
  });
}

beforeEach(() => {
  db.reset();
  sendAIMessage.mockClear();
  aiReply = '{"conflicts": []}';
});

const D1_QUOTE = 'runner が CAS で claim してから 掃除 を実行する';
const D1_PLAN_QUOTE = 'runner は CAS を使わず掃除を実行する';

// Every (replaced or replacing decision) x (conflict kind) must hold the plan back.
const COUNTEREXAMPLES = [
  { id: 'D1', decisionQuote: D1_QUOTE, planQuote: D1_PLAN_QUOTE },
  { id: 'D2', decisionQuote: REPLACING_ANSWER, planQuote: PLAN_QUOTE },
].flatMap((d) => ['rejected', 'not_done', 'different_approach'].map((kind) => ({ ...d, kind })));

describe('a decision replaced by a later answer, through maybeAutoApprovePlan', () => {
  test.each(COUNTEREXAMPLES)(
    '置き換えられた決定の衝突は maybeAutoApprovePlan で承認されず質問になる: $id $kind',
    async ({ id, decisionQuote, planQuote, kind }) => {
      answerReplacingD1();
      db.state.plan = `# 計画\n\n${planQuote}\n`;
      aiReply = JSON.stringify({
        conflicts: [{ decisionId: id, decisionQuote, planQuote, kind, reason: '食い違う' }],
      });

      const result = await approve();

      expect(sendAIMessage).toHaveBeenCalledTimes(1);
      expect(result.autoApproved).toBe(false);
      expect(result.newStatus).toBe('awaiting_question');
      expect(db.state.task.workflowStatus).toBe('awaiting_question');
      expect(db.state.questions).toHaveLength(1);
      expect(db.state.questions[0]).toContain(planQuote);
      expect(causes()).toContain('plan_decision_conflict_question');
      expect(causes()).not.toContain('auto_approve_plan');
    },
  );

  test('衝突なしの返答は maybeAutoApprovePlan で承認される', async () => {
    answerReplacingD1();
    db.state.plan = '# 計画\n\n状態を読むだけにして掃除を実行する。\n';

    const result = await approve();

    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    expect(result.autoApproved).toBe(true);
    expect(db.state.task.workflowStatus).toBe('plan_approved');
    expect(db.state.questions).toHaveLength(0);
    expect(causes()).toContain('auto_approve_plan');
  });
});

describe('task 1952: a plan a person rejected, through maybeAutoApprovePlan', () => {
  test('場面2: 保存の後に差し戻しがあれば承認されず、auto_approve_plan も記録されない', async () => {
    db.state.plan = '# 計画\n\n状態を読むだけにして掃除を実行する。\n';
    db.add({ cause: 'file_saved:plan' });
    db.add({ cause: 'manual_plan_rejected' });

    const result = await approve();

    expect(result).toEqual({ newStatus: 'plan_created', autoApproved: false });
    expect(db.state.task.workflowStatus).toBe('plan_created');
    expect(causes()).not.toContain('auto_approve_plan');
  });
});
