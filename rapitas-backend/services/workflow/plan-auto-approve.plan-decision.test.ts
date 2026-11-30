/**
 * plan-auto-approve.plan-decision.test
 *
 * Task 1584: a plan that contradicts an operator decision must not be
 * auto-approved — it goes to a question carrying the counterexample, even when
 * the plan critic already gave up (plan_critic_exhausted). Imports only
 * plan-auto-approve so that, without the gate, these tests fail on behaviour
 * (the plan gets approved) rather than on a missing module.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';
import { createFakeDb, DECISION_QUOTE } from './plan-decision/plan-decision-test-db';

const db = createFakeDb();
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
mock.module('../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../config/database', () => ({ prisma: db.prisma }));

let aiReply = '{"conflicts": []}';
const sendAIMessage = mock(async () => ({ content: aiReply, tokensUsed: 1 }));
mock.module('../../utils/ai-client', () => aiClientStub({ sendAIMessage }));

const questions: string[] = [];
mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: async () => null,
  writeWorkflowFile: async (_taskId: number, type: string, content: string) => {
    if (type === 'question') questions.push(content);
    return content;
  },
}));
mock.module('../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => null,
}));
mock.module('./plan-approval-queue-sync', () => ({
  syncAfterPlanApprovalAndNotifyTheme: async () => ({ released: 0 }),
}));
// The growth gate (task 1622) has its own tests in plan-growth/.
mock.module('./plan-growth/plan-growth-gate', () => ({
  PLAN_GROWTH_HOLD_CAUSE: 'plan_growth_hold',
  MAX_CARVE_OUTS: 2,
  evaluatePlanGrowth: async () => ({ verdict: 'pass', content: null }),
}));
mock.module('../memory/decision-journal', () => ({ recordPlanDecision: async () => {} }));

const { maybeAutoApprovePlan } = await import('./plan-auto-approve');
const { releaseTaskExecutionLock } = await import('../agents/task-execution-lock');

const approve = () => maybeAutoApprovePlan(1, 'ja', { autoAdvance: false });
const causes = () => db.state.transitions.map((t) => t.cause);

const CONTRADICTING = [
  {
    kind: 'rejected',
    planQuote: '却下案1: runner が CAS で claim する案は採らない',
  },
  { kind: 'not_done', planQuote: 'claim の仕組みは今回は作らないものとする' },
  { kind: 'different_approach', planQuote: 'runner は状態を読むだけにして掃除を実行する' },
];

function replyWithConflict(kind: string, planQuote: string): void {
  aiReply = JSON.stringify({
    conflicts: [
      { decisionId: 'D1', decisionQuote: DECISION_QUOTE, planQuote, kind, reason: '食い違う' },
    ],
  });
}

beforeEach(() => {
  db.reset();
  questions.length = 0;
  sendAIMessage.mockClear();
  aiReply = '{"conflicts": []}';
});

describe('a plan contradicting an operator decision', () => {
  for (const { kind, planQuote } of CONTRADICTING) {
    test(`${kind}: not approved, asked with both quotes`, async () => {
      db.state.plan = `# 計画\n\n${planQuote}\n`;
      replyWithConflict(kind, planQuote);

      const result = await approve();

      expect(result.autoApproved).toBe(false);
      expect(result.newStatus).toBe('awaiting_question');
      expect(db.state.task.workflowStatus).toBe('awaiting_question');
      expect(questions[0]).toContain(planQuote);
      expect(questions[0]).toContain(DECISION_QUOTE);
      expect(causes()).toContain('plan_decision_checked');
      expect(causes()).toContain('plan_decision_conflict_question');
      expect(causes()).not.toContain('auto_approve_plan');
    });
  }

  test('stays unapproved after the plan critic exhausted its bounces', async () => {
    const { planQuote, kind } = CONTRADICTING[0];
    db.state.plan = `# 計画\n\n${planQuote}\n`;
    db.add({ cause: 'plan_critic_exhausted' });
    replyWithConflict(kind, planQuote);

    const result = await approve();

    expect(result.autoApproved).toBe(false);
    expect(db.state.task.workflowStatus).toBe('awaiting_question');
    expect(causes()).not.toContain('auto_approve_plan');
  });
});

describe('a stop while the model is judging', () => {
  test('neither approves nor asks', async () => {
    const { planQuote, kind } = CONTRADICTING[0];
    db.state.plan = `# 計画

${planQuote}
`;
    replyWithConflict(kind, planQuote);
    // Releasing without an owner is what an execution stop does.
    sendAIMessage.mockImplementationOnce(async () => {
      releaseTaskExecutionLock(1);
      return { content: aiReply, tokensUsed: 1 };
    });

    const result = await approve();

    expect(result).toMatchObject({ autoApproved: false, newStatus: 'plan_created' });
    expect(db.state.task.workflowStatus).toBe('plan_created');
    expect(questions).toHaveLength(0);
    expect(causes()).not.toContain('plan_decision_conflict_question');
  });
});

describe('plans that stay auto-approved', () => {
  test('a plan that follows the decision', async () => {
    db.state.plan = '# 計画\n\nrunner が CAS で claim してから掃除する。\n';

    const result = await approve();

    expect(result.autoApproved).toBe(true);
    expect(db.state.task.workflowStatus).toBe('plan_approved');
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    expect(questions).toHaveLength(0);
  });

  test('a task with no operator decision, without calling the model', async () => {
    db.state.task.description = '掃除が二重に走る。';
    db.state.plan = '# 計画\n';

    const result = await approve();

    expect(result.autoApproved).toBe(true);
    expect(sendAIMessage).not.toHaveBeenCalled();
    expect(causes()).toEqual(['auto_approve_plan']);
  });
});
