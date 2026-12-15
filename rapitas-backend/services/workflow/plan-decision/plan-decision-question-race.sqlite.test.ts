/**
 * plan-decision-question-race.sqlite.test
 *
 * Task 1870: a conflicting plan must end up as an answerable question even when
 * the task row moves or a write fails midway, and never as a question body left
 * behind a plan waiting for approval. Uses a real SQLite database; failures are
 * injected with triggers and a client proxy.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { aiClientStub } from '../../../tests/helpers/ai-client-stub';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

/** Runs inside the next transaction(s), before the code under test touches `tx`. */
let onTransaction: ((tx: typeof db) => Promise<void>) | null = null;
/** Runs just before a task CAS inside a transaction. */
let beforeCas: ((tx: typeof db) => Promise<void>) | null = null;
const wrapTx = (tx: typeof db) =>
  new Proxy(tx, {
    get(target, key) {
      if (key !== 'task') return Reflect.get(target, key);
      return new Proxy(target.task, {
        get(model, method) {
          if (method !== 'updateMany') return Reflect.get(model, method);
          return async (args: Parameters<typeof db.task.updateMany>[0]) => {
            await beforeCas?.(target);
            return model.updateMany(args);
          };
        },
      });
    },
  });
const client = new Proxy(db, {
  get(target, key) {
    if (key !== '$transaction') return Reflect.get(target, key);
    return (fn: (tx: typeof db) => Promise<unknown>) =>
      target.$transaction(async (tx) => {
        await onTransaction?.(tx as typeof db);
        return fn(wrapTx(tx as typeof db));
      });
  },
});
mock.module('../../../config/database', () => ({
  prisma: client,
  ensureDatabaseConnection: async () => {},
}));
const config = { ...(await import('../../../config')) };
mock.module('../../../config', () => ({ ...config, prisma: client }));

const PLAN_QUOTE = '現在の workflowStatus が null と draft のどちらでもない候補です';
const DECISION_QUOTE = '質問に入る前の段階が実装・検証のものを対象にする';
const PLAN = `# 計画\n\n${PLAN_QUOTE}\n`;
const CONFLICT = {
  decisionId: 'D1',
  decisionQuote: DECISION_QUOTE,
  planQuote: PLAN_QUOTE,
  kind: 'different_approach' as const,
  reason: '対象が違う',
};
const OLD_QUESTION = '# 以前の質問\n';
mock.module('../../../utils/ai-client', () =>
  aiClientStub({
    sendAIMessage: async () => ({
      content: JSON.stringify({ conflicts: [CONFLICT] }),
      tokensUsed: 1,
    }),
  }),
);
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => null,
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerRedispatchAfterResume: async () => {},
  triggerReExecutionAfterAnswer: async () => {},
}));
mock.module('../workflow-redispatch', () => ({
  REDISPATCH_DELAY_MS: 1000,
  scheduleWorkflowRedispatch: () => {},
}));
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
const { realtimeService } = await import('../../communication/realtime-service');
realtimeService.broadcast = mock(() => undefined);

const { maybeAutoApprovePlan } = await import('../plan-auto-approve');
const { settlePlanCreated } = await import('../workflow-runner-plan-approval');
const { raiseDecisionQuestion } = await import('./plan-decision-question');
const { collectOperatorDecisions, hashDecisions, hashText } = await import('./operator-decisions');
const { registerCritique } = await import('../phase-critic/critic-inflight');
const { guardQueueWrites } = await import('../workflow-runner-queue-guard');
const { claimOf } = await import('../workflow-runner-item-claim');
const { WorkflowQueueService } = await import('../workflow-queue');
const { applyQuestionAnswerByKind } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const INJECTED_AT = new Date('2100-01-01T00:00:00Z');
const PAUSE = 'plan_decision_conflict_question';

/** A task in the order task 1857 went through: asked, answered, bounced, judged. */
async function seed1857(over: Record<string, unknown> = {}) {
  const task = await db.task.create({
    data: {
      title: '回答待ちの作業ツリーを守る',
      description: `## 決定事項\n- ${DECISION_QUOTE}`,
      status: 'in-progress',
      workflowStatus: 'plan_created',
      autoApprovePlan: true,
      ...over,
    },
  });
  const taskId = task.id;
  const file = (fileType: string, content: string) =>
    db.workflowFile.create({
      data: {
        taskId,
        fileType,
        content,
        sha256: hashText(content),
        sizeBytes: Buffer.byteLength(content),
      },
    });
  await file('plan', PLAN);
  await file('question', OLD_QUESTION);
  let minute = 0;
  const row = (cause: string, toStatus: string, metadata: Record<string, unknown> = {}) =>
    db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'draft',
        toStatus,
        actor: 'system',
        cause,
        phase: 'plan',
        metadata: JSON.stringify(metadata),
        createdAt: new Date(Date.UTC(2026, 11, 8, 11, 9 + minute++)),
      },
    });
  await row('question_saved', 'awaiting_question');
  await row('question_resolved', 'draft', {
    operatorAnswer: { answer: 'design:d1: C。理由: 作業ツリーを守る' },
  });
  await row('plan_critic_failed', 'research_done');
  const hashes = {
    planHash: hashText(PLAN),
    decisionsHash: hashDecisions(await collectOperatorDecisions(taskId)),
  };
  await row('plan_decision_checked', 'plan_created', {
    result: 'conflict',
    ...hashes,
    conflicts: [CONFLICT],
  });
  const evaluation = { status: 'conflict' as const, ...hashes, conflicts: [CONFLICT] };
  return { taskId, evaluation };
}

const state = (id: number) => db.task.findUniqueOrThrow({ where: { id } });
const pauses = (taskId: number) =>
  db.workflowTransition.findMany({ where: { taskId, cause: PAUSE } });
const question = async (taskId: number) =>
  (
    await db.workflowFile.findUniqueOrThrow({
      where: { taskId_fileType: { taskId, fileType: 'question' } },
    })
  ).content;
const approve = (taskId: number) => maybeAutoApprovePlan(taskId, 'ja', { autoAdvance: false });

function fakeQueue() {
  const writes: { status: string; currentPhase?: string }[] = [];
  return {
    writes,
    queue: {
      updateStatus: async (_id: number, status: string, extra?: { currentPhase?: string }) => {
        writes.push({ status, ...extra });
      },
    },
  };
}
const runner = (taskId: number, q: ReturnType<typeof fakeQueue>) =>
  settlePlanCreated(q.queue, { id: 1, taskId }, () => {});

/** The runner's real queue writer over a claimed item; the hook runs just before an approval wait. */
async function claimedRunner(taskId: number, beforeApprovalWait?: () => Promise<unknown>) {
  const item = await db.workflowQueueItem.create({
    data: { taskId, status: 'running', currentPhase: 'plan_created', startedAt: new Date() },
  });
  const guarded = guardQueueWrites(
    WorkflowQueueService.getInstance(),
    claimOf(item as unknown as Parameters<typeof claimOf>[0]),
    taskId,
    () => 'plan_created',
  );
  const queue: typeof guarded = {
    ...guarded,
    updateStatus: async (id, status, extra) => {
      if (status === 'waiting_approval') await beforeApprovalWait?.();
      return guarded.updateStatus(id, status, extra);
    },
  };
  const events: string[] = [];
  return {
    events,
    run: () =>
      settlePlanCreated(queue, { id: item.id, taskId }, (_item, _task, event, phase) =>
        events.push(`${event}:${phase}`),
      ),
    row: () => db.workflowQueueItem.findUniqueOrThrow({ where: { id: item.id } }),
  };
}

/** Moves the task row the moment a question body is written. */
async function touchTaskOnQuestionSave() {
  for (const event of ['INSERT', 'UPDATE']) {
    await db.$executeRawUnsafe(
      `CREATE TRIGGER touch_on_${event} AFTER ${event} ON "WorkflowFile" WHEN NEW."fileType" = 'question'
       BEGIN UPDATE "Task" SET "updatedAt" = ${INJECTED_AT.getTime()} WHERE "id" = NEW."taskId"; END`,
    );
  }
}
const failPauseRecord = () =>
  db.$executeRawUnsafe(
    `CREATE TRIGGER fail_pause BEFORE INSERT ON "WorkflowTransition" WHEN NEW."cause" = '${PAUSE}'
     BEGIN SELECT RAISE(ABORT, 'injected pause failure'); END`,
  );

beforeEach(() => {
  onTransaction = null;
  beforeCas = null;
});
afterEach(async () => {
  for (const name of ['touch_on_INSERT', 'touch_on_UPDATE', 'fail_pause']) {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name}`);
  }
});
afterAll(dispose);

describe('from maybeAutoApprovePlan', () => {
  test('1857 order: parks despite a row update after the question save', async () => {
    const { taskId } = await seed1857();
    await touchTaskOnQuestionSave();

    const result = await approve(taskId);

    expect(result.newStatus).toBe('awaiting_question');
    const task = await state(taskId);
    expect(task.workflowStatus).toBe('awaiting_question');
    // Proves the injection fired rather than silently doing nothing.
    expect(task.updatedAt.getTime()).toBe(INJECTED_AT.getTime());
    expect(await pauses(taskId)).toHaveLength(1);
    expect(await question(taskId)).toContain(PLAN_QUOTE);
  });

  test('a failed pause record leaves no question', async () => {
    const { taskId } = await seed1857();
    await failPauseRecord();

    const result = await approve(taskId);

    expect(result).toMatchObject({ autoApproved: false, newStatus: 'plan_created' });
    expect((await state(taskId)).workflowStatus).toBe('plan_created');
    expect(await question(taskId)).toBe(OLD_QUESTION);
    expect(await pauses(taskId)).toHaveLength(0);
  });

  test.each(['keep', 'revise'])(
    'keep and revise are accepted after an older question: %s',
    async (key) => {
      const { taskId } = await seed1857();
      await approve(taskId);

      const answered = await applyQuestionAnswerByKind({
        taskId,
        actor: 'user',
        answer: key,
        selections: [{ questionId: 'PD1', selectedKey: key }],
      });

      expect(answered.toStatus).toBe(key === 'keep' ? 'plan_approved' : 'research_done');
      expect((await state(taskId)).workflowStatus).toBe(answered.toStatus);
    },
  );
});

describe('raiseDecisionQuestion', () => {
  test('row updated before the CAS is retried', async () => {
    const { taskId, evaluation } = await seed1857();
    beforeCas = async (tx) => {
      beforeCas = null;
      await tx.task.update({ where: { id: taskId }, data: { updatedAt: INJECTED_AT } });
    };

    expect(await raiseDecisionQuestion(taskId, evaluation)).toBe(true);
    expect((await state(taskId)).workflowStatus).toBe('awaiting_question');
    expect(await pauses(taskId)).toHaveLength(1);
  });

  test('third attempt parks', async () => {
    const { taskId, evaluation } = await seed1857();
    let attempts = 0;
    onTransaction = async () => {
      if (++attempts < 3) throw new Error('database is locked');
    };

    expect(await raiseDecisionQuestion(taskId, evaluation)).toBe(true);
    expect(attempts).toBe(3);
    expect(await pauses(taskId)).toHaveLength(1);
  });

  test('three failures throw and leave no question', async () => {
    const { taskId, evaluation } = await seed1857();
    let attempts = 0;
    onTransaction = async () => {
      attempts++;
      throw new Error('database is locked');
    };

    await expect(raiseDecisionQuestion(taskId, evaluation)).rejects.toMatchObject({
      name: 'DecisionQuestionWriteError',
    });
    expect(attempts).toBe(3);
    expect(await question(taskId)).toBe(OLD_QUESTION);
    expect((await state(taskId)).workflowStatus).toBe('plan_created');
  });

  test('two concurrent raises park once', async () => {
    const { taskId, evaluation } = await seed1857();

    const results = await Promise.all([
      raiseDecisionQuestion(taskId, evaluation),
      raiseDecisionQuestion(taskId, evaluation),
    ]);

    expect(results.sort()).toEqual([false, true]);
    expect(await pauses(taskId)).toHaveLength(1);
    expect(await db.workflowFileVersion.count({ where: { taskId, fileType: 'question' } })).toBe(1);
  });

  test('a plan re-saved before parking is not asked', async () => {
    const { taskId, evaluation } = await seed1857();
    await db.workflowFile.update({
      where: { taskId_fileType: { taskId, fileType: 'plan' } },
      data: { content: `${PLAN}書き直し`, sha256: 'resaved' },
    });

    expect(await raiseDecisionQuestion(taskId, evaluation)).toBe(false);
    expect(await question(taskId)).toBe(OLD_QUESTION);
    expect((await state(taskId)).workflowStatus).toBe('plan_created');
  });

  test('a todo task is parked as in-progress so a later keep can approve it', async () => {
    const { taskId, evaluation } = await seed1857({ status: 'todo' });

    expect(await raiseDecisionQuestion(taskId, evaluation)).toBe(true);
    expect((await state(taskId)).status).toBe('in-progress');
  });
});

describe('from the runner (settlePlanCreated)', () => {
  test('runner parks a conflicting plan and it can be answered', async () => {
    const { taskId } = await seed1857();
    const q = fakeQueue();

    expect(await runner(taskId, q)).toBe('break');

    expect((await state(taskId)).workflowStatus).toBe('awaiting_question');
    expect(q.writes).toEqual([{ status: 'queued', currentPhase: 'awaiting_question' }]);
    const answered = await applyQuestionAnswerByKind({
      taskId,
      actor: 'user',
      answer: 'revise',
      selections: [{ questionId: 'PD1', selectedKey: 'revise' }],
    });
    expect(answered.toStatus).toBe('research_done');
  });

  test('a write failure reaches the retry path instead of waiting for approval', async () => {
    const { taskId } = await seed1857();
    await failPauseRecord();
    const q = fakeQueue();

    await expect(runner(taskId, q)).rejects.toMatchObject({ name: 'DecisionQuestionWriteError' });
    expect(q.writes).toEqual([]);
    expect(await question(taskId)).toBe(OLD_QUESTION);
  });

  test('runner does not ask while a critique starts', async () => {
    const { taskId } = await seed1857();
    let settle = () => {};
    onTransaction = async () => {
      onTransaction = null;
      registerCritique(taskId, new Promise<void>((resolve) => (settle = resolve)));
    };
    const q = fakeQueue();

    expect(await runner(taskId, q)).toBe('continue');
    expect(q.writes).toEqual([]);
    expect((await state(taskId)).workflowStatus).toBe('plan_created');
    expect(await question(taskId)).toBe(OLD_QUESTION);
    settle();
  });

  test('an already parked task is not set to waiting_approval', async () => {
    const { taskId } = await seed1857({
      workflowStatus: 'awaiting_question',
      autoApprovePlan: false,
    });
    const claimed = await claimedRunner(taskId);

    expect(await claimed.run()).toBe('break');
    expect(await claimed.row()).toMatchObject({
      status: 'queued',
      currentPhase: 'awaiting_question',
    });
  });

  test('a question parked just before the approval wait is not overwritten', async () => {
    const { taskId, evaluation } = await seed1857({ autoApprovePlan: false });
    const claimed = await claimedRunner(taskId, () => raiseDecisionQuestion(taskId, evaluation));

    expect(await claimed.run()).toBe('break');

    expect((await state(taskId)).workflowStatus).toBe('awaiting_question');
    expect(await claimed.row()).toMatchObject({
      status: 'queued',
      currentPhase: 'awaiting_question',
    });
    expect(claimed.events).toEqual(['execution_requeued:awaiting_question']);
  });

  test('a question parked after the approval wait releases the item', async () => {
    const { taskId, evaluation } = await seed1857({ autoApprovePlan: false });
    const claimed = await claimedRunner(taskId);

    await claimed.run();
    expect(await claimed.row()).toMatchObject({ status: 'waiting_approval' });
    expect(claimed.events).toEqual(['waiting_approval:plan_created']);
    expect(await raiseDecisionQuestion(taskId, evaluation)).toBe(true);
    expect(await claimed.row()).toMatchObject({ status: 'queued' });
  });

  test('a manual rejection still waits for approval without a question', async () => {
    const { taskId } = await seed1857();
    await db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_created',
        toStatus: 'plan_created',
        actor: 'user',
        cause: 'manual_plan_rejected',
        phase: 'plan',
        metadata: '{}',
      },
    });
    const q = fakeQueue();

    expect(await runner(taskId, q)).toBe('break');
    expect(q.writes).toEqual([{ status: 'waiting_approval', currentPhase: 'plan_created' }]);
    expect(await pauses(taskId)).toHaveLength(0);
  });
});
