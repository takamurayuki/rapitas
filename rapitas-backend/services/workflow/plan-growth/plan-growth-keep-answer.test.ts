/**
 * plan-growth-keep-answer.test
 *
 * Task 1750: answering the plan/decision question with `keep` must also allow
 * that version's growth. Goes through the real answer handler and the real
 * growth gate on a temporary SQLite database; never imports the new helper.
 */
import { describe, test, expect, mock, beforeEach, afterAll } from 'bun:test';
import {
  db,
  dispose,
  ctl,
  evaluatePlanGrowth,
  writeWorkflowFile,
  GROWN,
  plan,
  sha,
  seed,
  system,
  reopen,
  allowedOf,
  resetCtl,
} from './plan-growth-gate.test-setup';

mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerRedispatchAfterResume: async () => {},
  triggerReExecutionAfterAnswer: async () => 'started',
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-decision-hold', () => ({
  reconcileDecisionsAfterAnswer: async () => {},
  redispatchHeldByDecision: async () => false,
}));
const realNotify = { ...(await import('../../communication/notification-service')) };
mock.module('../../communication/notification-service', () => ({
  ...realNotify,
  notifyIntakeQuestionPending: async () => null,
}));
const realQueueSync = { ...(await import('../plan-approval-queue-sync')) };
mock.module('../plan-approval-queue-sync', () => ({
  ...realQueueSync,
  syncAfterPlanApprovalAndNotifyTheme: async () => ({ released: 0 }),
}));
const realJournal = { ...(await import('../../memory/decision-journal')) };
mock.module('../../memory/decision-journal', () => ({
  ...realJournal,
  recordPlanDecision: async () => null,
}));
mock.module('../workflow-orchestrator', () => ({
  WorkflowOrchestrator: {
    getInstance: () => ({ advanceWorkflow: async () => ({ success: true }) }),
  },
}));

const { handleAnswerWorkflowQuestion } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume');
const { applyQuestionAnswerByKind } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');
const { renderDecisionQuestion } = await import('../plan-decision/plan-decision-question');
const { PLAN_DECISION_QUESTION_CAUSE } = await import('../plan-decision/plan-decision-causes');
const { collectOperatorDecisions, hashDecisions } =
  await import('../plan-decision/operator-decisions');

type Source = 'ui' | 'operator';
const PLAN = plan(GROWN);
const REWRITTEN = plan(GROWN, '書き換え後');
const keep = [{ questionId: 'PD1', selectedKey: 'keep' }];
const revise = [{ questionId: 'PD1', selectedKey: 'revise' }];

/** Parks a grown plan on the plan/decision question. */
async function pause(autoApprovePlan = true): Promise<number> {
  const taskId = await seed(PLAN);
  const decisionsHash = hashDecisions(await collectOperatorDecisions(taskId));
  await writeWorkflowFile(
    taskId,
    'question',
    renderDecisionQuestion({
      status: 'unjudged',
      planHash: sha(PLAN),
      decisionsHash,
      conflicts: [],
    }),
  );
  await db.task.update({
    where: { id: taskId },
    data: { workflowStatus: 'awaiting_question', autoApprovePlan },
  });
  await db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'plan_created',
      toStatus: 'awaiting_question',
      actor: 'system',
      cause: PLAN_DECISION_QUESTION_CAUSE,
      metadata: JSON.stringify({
        previousStatus: 'plan_created',
        kind: 'execution_continuation',
        planHash: sha(PLAN),
        decisionsHash,
      }),
    },
  });
  return taskId;
}

const answerVia = (taskId: number, source: Source, selections?: typeof keep) =>
  handleAnswerWorkflowQuestion({
    params: { taskId: String(taskId) },
    body: { answer: '回答します', selections },
    set: {},
    headers: { 'x-rapitas-source': source },
  });

const statusOf = async (taskId: number) =>
  (await db.task.findUnique({ where: { id: taskId } }))?.workflowStatus;
const basesOf = async (taskId: number) =>
  (await allowedOf(taskId)).map((e) => (JSON.parse(e.payload) as { basis: string }).basis);

/** The planner saves a version again and the system judges it. */
async function resave(taskId: number, content: string) {
  await writeWorkflowFile(taskId, 'plan', content);
  await reopen(taskId);
  return evaluatePlanGrowth(taskId, system);
}

beforeEach(resetCtl);
afterAll(async () => {
  // The auto-advance timer fires 1s after an approval.
  await Bun.sleep(1100);
  await dispose();
});

describe('keep allows the kept version', () => {
  for (const source of ['operator', 'ui'] as const) {
    test(`${source} keep approves the grown plan without carving it out`, async () => {
      const taskId = await pause();

      const result = await answerVia(taskId, source, keep);

      expect(result.toStatus).toBe('plan_approved');
      expect(await statusOf(taskId)).toBe('plan_approved');
      expect(await basesOf(taskId)).toEqual(['plan_decision_keep']);
      expect(await db.task.count({ where: { parentId: taskId } })).toBe(0);
      expect(ctl.aiCalls).toBe(0);
    });
  }

  test('a held keep also lets the operator approve the same version', async () => {
    const taskId = await pause(false);
    await answerVia(taskId, 'operator', keep);
    expect(await statusOf(taskId)).toBe('plan_created');

    const verdict = await evaluatePlanGrowth(taskId, { approver: 'operator', redispatch: false });

    expect(verdict.verdict).toBe('pass');
    expect(await basesOf(taskId)).toEqual(['plan_decision_keep']);
  });

  test('judging the kept version twice stays allowed', async () => {
    const taskId = await pause(false);
    await answerVia(taskId, 'operator', keep);

    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
  });
});

describe('answers that give no keep allowance', () => {
  test('a keep under a delegated label is kept as a growth, not as a keep allowance', async () => {
    const taskId = await pause();

    const result = await applyQuestionAnswerByKind({
      taskId,
      actor: 'user',
      answer: '委任で回答',
      selections: keep,
      sourceLabel: 'ラピの委任回答',
    });

    expect(result.toStatus).toBe('plan_approved');
    expect(await basesOf(taskId)).toEqual(['growth_kept']);
  });

  const others = [
    ['revise', revise],
    ['free text', undefined],
  ] as const;
  for (const [name, selections] of others) {
    for (const source of ['operator', 'ui'] as const) {
      test(`${source} ${name}: the growth is allowed as user input`, async () => {
        const taskId = await pause();
        await answerVia(taskId, source, selections && [...selections]);

        const verdict = await resave(taskId, PLAN);

        expect(verdict.verdict).toBe('pass');
        expect(await basesOf(taskId)).toEqual(['user_input']);
      });
    }
  }

  test('an override recorded without a source label gives nothing', async () => {
    const taskId = await seed(PLAN);
    await db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'awaiting_question',
        toStatus: 'plan_created',
        actor: 'user',
        cause: 'plan_decision_override',
        metadata: JSON.stringify({ planHash: sha(PLAN), decisionsHash: 'd' }),
      },
    });

    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    expect(await basesOf(taskId)).toEqual(['growth_kept']);
  });

  /** Answers `keep`, then records a revision request from `revisionSource`. */
  async function reviseAfterKeep(revisionSource: string): Promise<number> {
    const taskId = await pause(false);
    await answerVia(taskId, 'operator', keep);
    await db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_created',
        toStatus: 'research_done',
        actor: 'user',
        cause: 'plan_revision_requested',
        metadata: JSON.stringify({ source: revisionSource, instruction: '直す' }),
      },
    });
    return taskId;
  }

  test('a revision after keep voids it even for the identical version', async () => {
    const taskId = await reviseAfterKeep('システム（自動採用）');

    expect((await resave(taskId, PLAN)).verdict).toBe('pass');
    expect(await basesOf(taskId)).toEqual(['growth_kept']);
  });

  test('an operator revision after keep allows as user input, not as keep', async () => {
    const taskId = await reviseAfterKeep('オペレーター');

    expect((await resave(taskId, PLAN)).verdict).toBe('pass');
    expect(await basesOf(taskId)).toEqual(['user_input']);
  });
});

describe('a plan rewritten after keep', () => {
  for (const source of ['operator', 'ui'] as const) {
    test(`${source} keep does not cover the new version`, async () => {
      const taskId = await pause(false);
      await answerVia(taskId, source, keep);

      const verdict = await resave(taskId, REWRITTEN);

      expect(verdict.verdict).toBe('pass');
      expect(await basesOf(taskId)).toEqual(['growth_kept']);
    });
  }
});

describe('the keep record cannot be read', () => {
  test('waits instead of carving or approving', async () => {
    const taskId = await pause(false);
    await answerVia(taskId, 'operator', keep);
    // Prisma hands out a new delegate per access, so the property itself is replaced.
    const real = db.workflowTransition;
    const failing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== 'findMany') return Reflect.get(target, prop, receiver);
        return (args: Parameters<typeof real.findMany>[0]) => {
          if (args?.where?.cause === 'plan_decision_override') throw new Error('db down');
          return target.findMany(args);
        };
      },
    });
    Object.defineProperty(db, 'workflowTransition', { value: failing, configurable: true });
    try {
      expect(await evaluatePlanGrowth(taskId, system)).toEqual({
        verdict: 'hold',
        reason: 'unreadable',
      });
      expect(await statusOf(taskId)).toBe('plan_created');
      expect(await basesOf(taskId)).toEqual([]);
    } finally {
      Object.defineProperty(db, 'workflowTransition', { value: real, configurable: true });
    }
  });
});
