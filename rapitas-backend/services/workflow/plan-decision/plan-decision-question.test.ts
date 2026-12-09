/**
 * plan-decision-question.test
 *
 * What each answer to the decision question does, through the real resume path:
 * keep stops re-asking, free text returns to the planner, and a time-out
 * answer requires the documented stop and recommendation.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { createFakeDb } from './plan-decision-test-db';
import { aiClientStub } from '../../../tests/helpers/ai-client-stub';

const db = createFakeDb();
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../config/database', () => ({ prisma: db.prisma }));
mock.module('../../../config', () => ({ prisma: db.prisma, createLogger: () => logger }));
const sendAIMessage = mock(async () => ({ content: 'わかりません', tokensUsed: 1 }));
mock.module('../../../utils/ai-client', () => aiClientStub({ sendAIMessage }));
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async () => question,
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
// `keep` now runs the auto-approval; these are the neighbours it would reach.
mock.module('../plan-growth/plan-growth-gate', () => ({
  PLAN_GROWTH_HOLD_CAUSE: 'plan_growth_hold',
  MAX_CARVE_OUTS: 2,
  evaluatePlanGrowth: async () => ({ verdict: 'pass', content: null }),
}));
mock.module('../plan-approval-queue-sync', () => ({
  syncAfterPlanApprovalAndNotifyTheme: async () => ({ released: 0 }),
}));
mock.module('../../memory/decision-journal', () => ({ recordPlanDecision: async () => {} }));
mock.module('../workflow-orchestrator', () => ({
  WorkflowOrchestrator: {
    getInstance: () => ({ advanceWorkflow: async () => ({ success: true }) }),
  },
}));

const { renderDecisionQuestion } = await import('./plan-decision-question');
const { evaluatePlanDecisions } = await import('./plan-decision-gate');
const { hashDecisions, hashText, collectOperatorDecisions } = await import('./operator-decisions');
const { PLAN_DECISION_QUESTION_CAUSE } = await import('./plan-decision-causes');
const { applyQuestionAnswerByKind } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');
const { parseQuestionOptionsBlock } = await import('../question-options-parser');
const { decideAnswerRouting, matchQuestionSelections } = await import('../question-answer-routing');

const PLAN = '# 計画\nrunner は読むだけ。';
const rows = (cause: string) => db.state.transitions.filter((t) => t.cause === cause);
const meta = (cause: string) => JSON.parse(rows(cause)[0].metadata);
const question = renderDecisionQuestion({
  status: 'conflict',
  planHash: 'p',
  decisionsHash: 'd',
  conflicts: [
    {
      decisionId: 'D1',
      decisionQuote: 'a|b の方式',
      planQuote: '別の\n方式',
      kind: 'not_done',
      reason: 'r',
    },
  ],
});

async function pause(): Promise<void> {
  const decisionsHash = hashDecisions(await collectOperatorDecisions(1));
  db.state.task.workflowStatus = 'awaiting_question';
  db.add({
    cause: PLAN_DECISION_QUESTION_CAUSE,
    toStatus: 'awaiting_question',
    metadata: JSON.stringify({
      previousStatus: 'plan_created',
      planHash: hashText(PLAN),
      decisionsHash,
    }),
  });
}

// Goes through the real dispatcher, so the picked option must reach the resume path.
const resume = (over: Partial<Parameters<typeof applyQuestionAnswerByKind>[0]>) =>
  applyQuestionAnswerByKind({ taskId: 1, actor: 'user', ...over });
const keep = [{ questionId: 'PD1', selectedKey: 'keep' }];

beforeEach(async () => {
  db.reset();
  db.state.plan = PLAN;
  sendAIMessage.mockClear();
});

describe('question body', () => {
  test('carries both quotes and keeps the table intact', () => {
    expect(question).toContain('| a\\|b の方式 | 別の 方式 |');
    expect(parseQuestionOptionsBlock(question)?.questions[0].recommended).toBe('revise');
    expect(
      renderDecisionQuestion({
        status: 'unjudged',
        planHash: 'p',
        decisionsHash: 'd',
        conflicts: [],
      }),
    ).toContain('照合できませんでした');
  });

  test('revise routes to plan revision, keep resumes', () => {
    const route = (key: string) =>
      decideAnswerRouting(
        matchQuestionSelections(question, [{ questionId: 'PD1', selectedKey: key }]),
        { human: true },
      ).route;
    expect(route('revise')).toBe('revision');
    expect(route('keep')).toBe('resume');
  });

  test('正規の停止にある推奨 revise は採用し、停止がない場合は待つ', async () => {
    const { classifyStaleQuestion } = await import('../question-timeout/question-timeout-classify');
    const input = {
      content: question,
      themeAutoRunStopped: false,
      adoptedCount: 0,
      overrideHold: false,
    };
    const pause = {
      id: 1,
      cause: PLAN_DECISION_QUESTION_CAUSE,
      fromStatus: 'plan_created',
      metadata: JSON.stringify({
        previousStatus: 'plan_created',
        planHash: hashText(PLAN),
        decisionsHash: hashDecisions([]),
      }),
    };
    expect(classifyStaleQuestion(input)).toEqual({
      action: 'notify',
      reason: 'plan_decision_human_required',
    });
    expect(classifyStaleQuestion({ ...input, pause })).toMatchObject({
      action: 'adopt',
      dedicated: { kind: 'plan_decision', choice: 'revise' },
    });
    for (const flag of ['requiresOperatorAction', 'mutatesGate', 'planRevision']) {
      const content = question.replace('"key": "revise"', `"key": "revise", "${flag}": true`);
      expect(classifyStaleQuestion({ ...input, pause, content })).toEqual({
        action: 'notify',
        reason: 'marked',
      });
    }
  });
});

// Task 1761: all three free-text columns escape backslashes before pipes.
describe('conflict table cell escaping', () => {
  test.each([
    ['a backslash', String.raw`a\b`, String.raw`a\\b`],
    ['a trailing backslash', '末尾\\', '末尾\\\\'],
    ['a backslash before a pipe', String.raw`a\|b`, String.raw`a\\\|b`],
    ['a pipe', 'a|b', String.raw`a\|b`],
    ['plain text', 'abc', 'abc'],
    ['a backslash before a newline', 'a\\\nb', String.raw`a\\ b`],
  ])('escapes %s in every column', (_name, text, expected) => {
    const body = renderDecisionQuestion({
      status: 'conflict',
      planHash: 'p',
      decisionsHash: 'd',
      conflicts: [
        { decisionId: 'D1', decisionQuote: text, planQuote: text, kind: 'not_done', reason: text },
      ],
    });
    expect(body.split('\n')).toContain(
      `| ${expected} | ${expected} | 作らないとしている。${expected} |`,
    );
  });
});

describe('answering the decision question', () => {
  test('keep records the override and the same plan is not asked again', async () => {
    await pause();
    const result = await resume({ answer: 'この計画を維持', selections: keep });

    expect(result.toStatus).toBe('plan_approved');
    expect(rows('plan_decision_override')).toHaveLength(1);
    expect(meta('question_resolved').operatorAnswer).toBeUndefined();
    expect(await evaluatePlanDecisions(1)).toEqual({ status: 'pass' });
    expect(sendAIMessage).not.toHaveBeenCalled();
  });

  test('free text goes back to the planner as an instruction, not as approval', async () => {
    await pause();
    const result = await resume({ answer: 'runner が claim する形に直して' });

    expect(result.toStatus).toBe('research_done');
    expect(db.state.task.workflowStatus).toBe('research_done');
    expect(rows('plan_decision_override')).toHaveLength(0);
    expect(meta('plan_revision_requested').instruction).toBe('runner が claim する形に直して');
    const decisions = await collectOperatorDecisions(1);
    expect(decisions.at(-1)?.text).toBe('runner が claim する形に直して');
  });

  test('revise returns to the planner and the answer becomes a decision', async () => {
    await pause();
    const result = await resume({
      answer: '決定どおりに',
      selections: [{ questionId: 'PD1', selectedKey: 'revise' }],
    });

    expect(result.toStatus).toBe('research_done');
    expect(rows('plan_decision_override')).toHaveLength(0);
    expect((await collectOperatorDecisions(1)).at(-1)?.text).toContain('決定どおりに');
  });

  test('no body, or a system actor, records no override', async () => {
    await pause();
    await resume({});
    await pause();
    await expect(resume({ actor: 'system', answer: 'keep', selections: keep })).rejects.toThrow();

    expect(rows('plan_decision_override')).toHaveLength(0);
    expect(rows('plan_revision_requested')).toHaveLength(0);
  });
});

describe('answering another question', () => {
  test('the answer is on record before a planner status is restored', async () => {
    db.state.task.workflowStatus = 'awaiting_question';
    db.add({
      cause: 'file_saved:question',
      toStatus: 'awaiting_question',
      metadata: JSON.stringify({ previousStatus: 'research_done' }),
    });
    const original = db.prisma.task.update;
    let recordedAtRestore = -1;
    db.prisma.task.update = async (args) => {
      recordedAtRestore = rows('question_resolved').length;
      return original(args);
    };
    try {
      await resume({ answer: '保存先は DB にする' });
    } finally {
      db.prisma.task.update = original;
    }
    expect(recordedAtRestore).toBe(1);
  });

  test("a person's answer becomes a decision; a system answer does not", async () => {
    db.state.task.description = '';
    db.state.task.workflowStatus = 'awaiting_question';
    db.add({ cause: 'file_saved:question', toStatus: 'awaiting_question' });
    await resume({ actor: 'system', answer: '自動の回答' });
    expect(await collectOperatorDecisions(1)).toEqual([]);

    db.state.task.workflowStatus = 'awaiting_question';
    db.add({ cause: 'file_saved:question', toStatus: 'awaiting_question' });
    await resume({ answer: '保存先は DB にする' });
    expect((await collectOperatorDecisions(1)).map((d) => d.text)).toEqual(['保存先は DB にする']);
  });
});

describe('when a write fails while answering', () => {
  const pauseFor = (previousStatus: string) => {
    db.state.task.workflowStatus = 'awaiting_question';
    db.add({
      cause: 'file_saved:question',
      toStatus: 'awaiting_question',
      metadata: JSON.stringify({ previousStatus }),
    });
  };

  test.each(['research_done', 'plan_created', 'in_progress'])(
    'an answer that cannot be recorded leaves the pause (previous: %s)',
    async (previousStatus) => {
      pauseFor(previousStatus);
      const original = db.prisma.workflowTransition.create;
      db.prisma.workflowTransition.create = async (args) => {
        if (args.data.cause === 'question_resolved') throw new Error('db down');
        return original(args);
      };
      try {
        await expect(resume({ answer: '保存先は DB にする' })).rejects.toThrow('db down');
      } finally {
        db.prisma.workflowTransition.create = original;
      }
      expect(db.state.task.workflowStatus).toBe('awaiting_question');
      expect(rows('question_resolved')).toHaveLength(0);
    },
  );

  test('a failed free-text revision leaves the plan unapproved and asked again', async () => {
    await pause();
    const original = db.prisma.$transaction;
    db.prisma.$transaction = async () => {
      throw new Error('revision failed');
    };
    try {
      await expect(resume({ answer: 'runner が claim する形に直して' })).rejects.toThrow(
        'revision failed',
      );
    } finally {
      db.prisma.$transaction = original;
    }
    expect(db.state.task.workflowStatus).toBe('plan_created');
    expect(rows('plan_decision_override')).toHaveLength(0);
    expect((await evaluatePlanDecisions(1)).status).not.toBe('pass');
  });
});
