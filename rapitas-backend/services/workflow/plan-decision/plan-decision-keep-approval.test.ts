/**
 * plan-decision-keep-approval.test
 *
 * Task 1720: answering the decision question with `keep` must run the
 * auto-approval judgement again. Goes through the real dispatcher and never
 * imports the new helper, so without the fix these fail on the status.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { createFakeDb, DECISION_QUOTE } from './plan-decision-test-db';
import { aiClientStub } from '../../../tests/helpers/ai-client-stub';

const db = createFakeDb();
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../config/database', () => ({ prisma: db.prisma }));
mock.module('../../../config', () => ({ prisma: db.prisma, createLogger: () => logger }));
let aiReply = '{"conflicts": []}';
const sendAIMessage = mock(async () => ({ content: aiReply, tokensUsed: 1 }));
mock.module('../../../utils/ai-client', () => aiClientStub({ sendAIMessage }));
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async () => question,
  archiveWorkflowFile: async () => {},
  writeWorkflowFile: async (_t: number, _f: string, content: string) => content,
}));
mock.module('../../task/task-resolver', () => ({
  resolveTaskWorkflowState: async () => ({ ...db.state.task }),
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerRedispatchAfterResume: async () => {},
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume', () => ({
  applyIntakeQuestionAnswerLocked: async () => ({}),
}));
mock.module('../publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => false,
}));
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => null,
}));
mock.module('../auto-run/auto-run-notifications-shared', () => ({
  notifyOnce: async () => {},
  taskLabel: async () => '#1',
}));
mock.module('../plan-approval-queue-sync', () => ({
  syncAfterPlanApprovalAndNotifyTheme: async () => ({ released: 0 }),
}));
let growthFails = false;
// Runs between the judgement and its conditional approval.
let duringJudgement = () => {};
mock.module('../plan-growth/plan-growth-gate', () => ({
  PLAN_GROWTH_HOLD_CAUSE: 'plan_growth_hold',
  MAX_CARVE_OUTS: 2,
  evaluatePlanGrowth: async () => {
    if (growthFails) throw new Error('growth gate down');
    duringJudgement();
    return { verdict: 'pass', content: null };
  },
}));
mock.module('../../memory/decision-journal', () => ({ recordPlanDecision: async () => {} }));
const advanceWorkflow = mock(async () => ({ success: true }));
mock.module('../workflow-orchestrator', () => ({
  WorkflowOrchestrator: { getInstance: () => ({ advanceWorkflow }) },
}));

const { renderDecisionQuestion } = await import('./plan-decision-question');
const { hashDecisions, hashText, collectOperatorDecisions } = await import('./operator-decisions');
const { PLAN_DECISION_QUESTION_CAUSE } = await import('./plan-decision-causes');
const { applyQuestionAnswerByKind } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const question = renderDecisionQuestion({
  status: 'unjudged',
  planHash: 'p',
  decisionsHash: 'd',
  conflicts: [],
});

const PLAN = '# 計画\nrunner は読むだけ。';
const declaring = (file: string) =>
  `${PLAN}\n\n\`\`\`json:plan-declaration\n${JSON.stringify({ version: 1, files: [file] })}\n\`\`\`\n`;
const causes = () => db.state.transitions.map((t) => t.cause);

/** Parks the task on the decision question raised for `plan`. */
async function pause(plan: string = PLAN): Promise<void> {
  db.state.plan = plan;
  const decisionsHash = hashDecisions(await collectOperatorDecisions(1));
  db.state.task.workflowStatus = 'awaiting_question';
  db.add({
    cause: PLAN_DECISION_QUESTION_CAUSE,
    toStatus: 'awaiting_question',
    metadata: JSON.stringify({
      previousStatus: 'plan_created',
      planHash: hashText(plan),
      decisionsHash,
    }),
  });
}

const answer = (key: string, over: { actor?: 'user' | 'system'; answer?: string } = {}) =>
  applyQuestionAnswerByKind({
    taskId: 1,
    actor: 'user',
    selections: [{ questionId: 'PD1', selectedKey: key }],
    ...over,
  });

beforeEach(() => {
  db.reset();
  aiReply = '{"conflicts": []}';
  growthFails = false;
  duringJudgement = () => {};
  sendAIMessage.mockClear();
  advanceWorkflow.mockClear();
});

describe('keep with nothing else holding the plan', () => {
  test('approves the plan and starts the next phase once', async () => {
    await pause();

    const result = await answer('keep', { answer: 'この計画を維持' });

    expect(result.toStatus).toBe('plan_approved');
    expect(result).not.toHaveProperty('keptPlan');
    expect(db.state.task.workflowStatus).toBe('plan_approved');
    expect(causes().filter((c) => c === 'auto_approve_plan')).toHaveLength(1);
    expect(sendAIMessage).not.toHaveBeenCalled();
    await Bun.sleep(1100);
    expect(advanceWorkflow).toHaveBeenCalledTimes(1);
  });
});

describe('keep overlapping other work', () => {
  test('reports the stored status when another approver got there first', async () => {
    await pause();
    duringJudgement = () => {
      Object.assign(db.state.task, { workflowStatus: 'plan_approved', updatedAt: new Date(9000) });
    };

    const result = await answer('keep');

    expect(result.toStatus).toBe('plan_approved');
    expect(causes()).not.toContain('auto_approve_plan');
    await Bun.sleep(1100);
    expect(advanceWorkflow).not.toHaveBeenCalled();
  });

  test('a second keep is refused and approves nothing twice', async () => {
    await pause();

    const results = await Promise.allSettled([answer('keep'), answer('keep')]);

    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(causes().filter((c) => c === 'auto_approve_plan')).toHaveLength(1);
    await Bun.sleep(1100);
    expect(advanceWorkflow).toHaveBeenCalledTimes(1);
  });

  test('returns the judged status when the status cannot be re-read', async () => {
    await pause();
    const original = db.prisma.task.findUnique;
    duringJudgement = () => {
      db.prisma.task.findUnique = async () => {
        throw new Error('db down');
      };
    };
    try {
      const result = await answer('keep');

      expect(result).toMatchObject({ ok: true, toStatus: 'plan_approved' });
      expect(db.state.task.workflowStatus).toBe('plan_approved');
    } finally {
      db.prisma.task.findUnique = original;
    }
  });
});

describe('keep does not skip the other gates', () => {
  // NOTE: An explicit protected file no longer holds (2026-12-05); a glob still does.
  test('a whole-repo glob keeps the plan waiting', async () => {
    await pause(declaring('**'));

    const result = await answer('keep');

    expect(result.toStatus).toBe('plan_created');
    expect(db.state.task.workflowStatus).toBe('plan_created');
    expect(causes()).toContain('plan_forbidden_change_hold');
    expect(causes()).not.toContain('auto_approve_plan');
  });

  test('a schema change keeps the plan waiting without granting the override', async () => {
    await pause(declaring('rapitas-backend/prisma/schema/task.prisma'));

    const result = await answer('keep');

    expect(result.toStatus).toBe('plan_created');
    expect(db.state.task.workflowStatus).toBe('plan_created');
    expect(causes()).toContain('plan_forbidden_change_hold');
    expect(causes()).not.toContain('auto_approve_plan');
    expect(db.state.task.forbiddenChangeOverride).toBe(false);
  });

  test('a plan changed after the question is asked about again', async () => {
    await pause();
    db.state.plan = '# 計画\n\nclaim の仕組みは作らない。';
    aiReply = JSON.stringify({
      conflicts: [
        {
          decisionId: 'D1',
          decisionQuote: DECISION_QUOTE,
          planQuote: 'claim の仕組みは作らない。',
          kind: 'not_done',
          reason: '食い違う',
        },
      ],
    });

    const result = await answer('keep');

    expect(result.toStatus).toBe('awaiting_question');
    expect(db.state.task.workflowStatus).toBe('awaiting_question');
    expect(causes()).not.toContain('auto_approve_plan');
  });

  test('a task that is no longer in progress is not approved', async () => {
    db.state.task.status = 'blocked';
    await pause();

    const result = await answer('keep');

    expect(result.toStatus).toBe('plan_created');
    expect(causes()).not.toContain('auto_approve_plan');
  });

  test('disabled auto-approval leaves the plan waiting', async () => {
    db.state.task.autoApprovePlan = false;
    await pause();

    const result = await answer('keep');

    expect(result.toStatus).toBe('plan_created');
    expect(causes()).not.toContain('auto_approve_plan');
  });

  test('a failing judgement still records the answer', async () => {
    growthFails = true;
    await pause();

    const result = await answer('keep');

    expect(result).toMatchObject({ ok: true, toStatus: 'plan_created' });
    expect(causes()).toContain('question_resolved');
    expect(causes()).not.toContain('auto_approve_plan');
  });
});

describe('answers that must not approve', () => {
  test('revise goes back to the planner', async () => {
    await pause();

    const result = await answer('revise', { answer: '決定どおりに' });

    expect(result.toStatus).toBe('research_done');
    expect(causes()).not.toContain('plan_decision_override');
    expect(causes()).not.toContain('auto_approve_plan');
  });

  test('a free-text answer with no picked option', async () => {
    await pause();

    const result = await applyQuestionAnswerByKind({ taskId: 1, actor: 'user', answer: 'keep' });

    expect(result.toStatus).toBe('research_done');
    expect(causes()).not.toContain('auto_approve_plan');
  });

  test('a system actor picking keep', async () => {
    await pause();

    // Task 1654: a system answer to this question needs the timeout pass's own payload.
    await expect(answer('keep', { actor: 'system' })).rejects.toThrow('推奨を選んでください');

    expect(causes()).not.toContain('auto_approve_plan');
    expect(db.state.task.workflowStatus).not.toBe('plan_approved');
  });
});
