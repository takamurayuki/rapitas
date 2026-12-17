/**
 * plan-decision-held-entrances.test
 *
 * Task 1915 kept the judge unchanged (verification split failed conditions X and Y).
 * These tests go through the production entrances the rejected fix would have touched
 * — parseJudgeReply, evaluatePlanDecisions (judgeOnce, reuse path), renderDecisionQuestion —
 * and pin that a replaced decision is still a conflict and the recommendation is still revise.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { aiClientStub } from '../../../tests/helpers/ai-client-stub';
import { createFakeDb } from './plan-decision-test-db';

const db = createFakeDb();
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../config/database', () => ({ prisma: db.prisma }));
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => null,
}));

const D1 = 'まず実データで残りの待ちを数えて確かめる';
const D2 = '完了条件を書き直した。件数が零でも実装は続けます';
const PLAN = '# 計画\n件数が零でも実装は続けます。\n';
let reply = '';
const sendAIMessage = mock(async () => ({ content: reply, tokensUsed: 1 }));
mock.module('../../../utils/ai-client', () => aiClientStub({ sendAIMessage }));

const { evaluatePlanDecisions } = await import('./plan-decision-gate');
const { parseJudgeReply } = await import('./plan-decision-judge');
const { renderDecisionQuestion } = await import('./plan-decision-question');
const { maybeAutoApprovePlan } = await import('../plan-auto-approve');

const entry = (kind: string, extra: Record<string, unknown> = {}) => ({
  decisionId: 'D1',
  decisionQuote: 'まず実データで残りの待ちを数えて',
  planQuote: '件数が零でも実装は続けます',
  kind,
  reason: 'r',
  ...extra,
});
const answer = (text: string, at: number) =>
  db.add({
    cause: 'question_resolved',
    metadata: JSON.stringify({ operatorAnswer: { answer: text } }),
    createdAt: new Date(at),
  });

beforeEach(() => {
  db.reset();
  db.state.task.description = '背景のみ';
  db.state.plan = PLAN;
  sendAIMessage.mockClear();
  answer(D1, 1000);
  answer(D2, 2000);
});

describe('held judge: production entrances', () => {
  test('自動承認の入口で食い違いを検出し、再実行しても revise 推奨の質問は1件だけ残る', async () => {
    reply = JSON.stringify({ conflicts: [entry('different_approach')] });
    const approve = () => maybeAutoApprovePlan(1, 'ja', { autoAdvance: false });
    expect(await approve()).toEqual({ autoApproved: false, newStatus: 'awaiting_question' });
    expect(await approve()).toEqual({ autoApproved: false, newStatus: 'awaiting_question' });
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    expect(db.state.questions).toHaveLength(1);
    expect(db.state.questions[0]).toContain('"id": "PD1"');
    expect(db.state.questions[0]).toContain('"recommended": "revise"');
    expect(db.state.questions[0]).toContain('件数が零でも実装は続けます');
    expect(db.state.transitions.map((t) => t.cause)).not.toContain('auto_approve_plan');
  });

  test('parseJudgeReply keeps a replaced decision as a conflict (no superseded kind)', () => {
    const decisions = [
      { id: 'D1', source: 'question_answer' as const, text: D1, decidedAt: new Date(1000) },
      { id: 'D2', source: 'question_answer' as const, text: D2, decidedAt: new Date(2000) },
    ];
    const v = parseJudgeReply(
      JSON.stringify({ conflicts: [entry('different_approach')] }),
      PLAN,
      decisions,
    );
    expect(v.result).toBe('conflict');
    const claim = parseJudgeReply(
      JSON.stringify({ conflicts: [entry('superseded', { supersededBy: 'D2' })] }),
      PLAN,
      decisions,
    );
    expect(claim.result).toBe('indeterminate');
  });

  test('gate passes when every conflict is superseded: held, the gate still blocks', async () => {
    reply = JSON.stringify({ conflicts: [entry('different_approach')] });
    const first = await evaluatePlanDecisions(1);
    expect(first.status).toBe('conflict');
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
  });

  test('gate reuses settled conflict through demoteSuperseded: held, reuse returns the same conflict', async () => {
    reply = JSON.stringify({ conflicts: [entry('different_approach')] });
    await evaluatePlanDecisions(1);
    sendAIMessage.mockClear();
    const again = await evaluatePlanDecisions(1);
    expect(again.status).toBe('conflict');
    expect(sendAIMessage).not.toHaveBeenCalled();
  });

  test('evaluatePlanDecisions records supersededBy in metadata: held, the record carries no supersededBy', async () => {
    reply = JSON.stringify({ conflicts: [entry('different_approach')] });
    await evaluatePlanDecisions(1);
    const row = db.state.transitions.find((t) => t.cause === 'plan_decision_checked')!;
    expect(row.metadata).not.toContain('supersededBy');
  });

  test('renderDecisionQuestion recommends revise with basis from conflicts: held, always revise', async () => {
    reply = JSON.stringify({ conflicts: [entry('different_approach')] });
    const ev = await evaluatePlanDecisions(1);
    if (ev.status !== 'conflict') throw new Error('expected conflict');
    const text = renderDecisionQuestion(ev);
    expect(text).toContain('"recommended": "revise"');
  });
});
