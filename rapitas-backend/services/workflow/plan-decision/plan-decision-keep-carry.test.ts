/**
 * plan-decision-keep-carry.test
 *
 * Task 1894: a `keep` answers the conflict it was asked about for that decision
 * set, so a re-saved plan is not asked again; a new conflict or a changed
 * decision set still stops. Real SQLite, through evaluatePlanDecisions and
 * applyPlanDecisionAnswer.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { aiClientStub } from '../../../tests/helpers/ai-client-stub';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
afterAll(dispose);

const D1_TEXT = 'runner が CAS で claim してから 掃除 を実行する';
const D2_TEXT = 'ログは JSON 行で書き出す方式を使う';
const PLAN_QUOTE = 'runner は状態を読むだけにする';
const conflictOf = (decisionId: string, decisionQuote: string) => ({
  decisionId,
  decisionQuote,
  planQuote: PLAN_QUOTE,
  kind: 'different_approach',
  reason: 'r',
});
let conflicts: ReturnType<typeof conflictOf>[] = [];
mock.module('../../../utils/ai-client', () =>
  aiClientStub({
    sendAIMessage: async () => ({ content: JSON.stringify({ conflicts }), tokensUsed: 1 }),
  }),
);
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => null,
}));

const { evaluatePlanDecisions } = await import('./plan-decision-gate');
const { applyPlanDecisionAnswer } = await import('./plan-decision-question');
const { writeWorkflowFile } = await import('../workflow-file-utils');

const d1 = () => conflictOf('D1', D1_TEXT);
const d2 = () => conflictOf('D2', D2_TEXT);
let taskId = 0;
let version = 0;

/** Save a different plan each time, as the planner does after a restart. */
const savePlan = () => writeWorkflowFile(taskId, 'plan', `# 計画 v${++version}\n\n${PLAN_QUOTE}\n`);
const addDecision = () =>
  db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'plan_created',
      toStatus: 'research_done',
      actor: 'system',
      cause: 'plan_growth_carved_out',
      metadata: JSON.stringify({ instruction: D2_TEXT }),
    },
  });

async function keep() {
  const evaluation = await evaluatePlanDecisions(taskId);
  if (evaluation.status !== 'conflict') throw new Error(`no conflict: ${evaluation.status}`);
  const outcome = await applyPlanDecisionAnswer({
    taskId,
    actor: 'user',
    selections: [{ questionId: 'PD1', selectedKey: 'keep' }],
    questionMeta: { planHash: evaluation.planHash, decisionsHash: evaluation.decisionsHash },
  });
  expect(outcome).toBe('override');
}

beforeEach(async () => {
  version = 0;
  conflicts = [d1()];
  const task = await db.task.create({
    data: {
      title: '維持',
      description: `## 決定事項\n- ${D1_TEXT}`,
      status: 'in-progress',
      workflowStatus: 'plan_created',
    },
  });
  taskId = task.id;
  await addDecision();
  await savePlan();
});

describe('a keep carries to a re-saved plan', () => {
  test('does not ask again about a conflict already kept', async () => {
    await keep();
    await savePlan();
    expect((await evaluatePlanDecisions(taskId)).status).toBe('pass');
  });

  test('records the decision ids the keep answered', async () => {
    await keep();
    const row = await db.workflowTransition.findFirst({
      where: { taskId, cause: 'plan_decision_override' },
    });
    expect(JSON.parse(row?.metadata ?? '{}').conflictDecisionIds).toEqual(['D1']);
  });

  test('still stops for a new conflict after a keep', async () => {
    await keep();
    await savePlan();
    conflicts = [d1(), d2()];
    const evaluation = await evaluatePlanDecisions(taskId);
    expect(evaluation.status).toBe('conflict');
    if (evaluation.status === 'conflict') {
      expect(evaluation.conflicts.map((c) => c.decisionId)).toEqual(['D2']);
    }
  });

  test('keep does not carry over when decisions changed', async () => {
    await keep();
    await db.task.update({
      where: { id: taskId },
      data: { description: `## 決定事項\n- ${D1_TEXT}\n- 追加の決定` },
    });
    await savePlan();
    expect((await evaluatePlanDecisions(taskId)).status).toBe('conflict');
  });

  test('keep recorded before the next check; an old-format override stays exact-match only', async () => {
    const evaluation = await evaluatePlanDecisions(taskId);
    if (evaluation.status !== 'conflict') throw new Error('expected conflict');
    await db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'awaiting_question',
        toStatus: 'plan_created',
        actor: 'user',
        cause: 'plan_decision_override',
        metadata: JSON.stringify({
          planHash: evaluation.planHash,
          decisionsHash: evaluation.decisionsHash,
        }),
      },
    });
    expect((await evaluatePlanDecisions(taskId)).status).toBe('pass');
    await savePlan();
    expect((await evaluatePlanDecisions(taskId)).status).toBe('conflict');
  });
});

type FindMany = typeof db.workflowTransition.findMany;
/** Make reads of one transition cause fail while `fn` runs. */
async function failingReads<T>(cause: string, fn: () => Promise<T>): Promise<T> {
  const original = db.workflowTransition.findMany;
  db.workflowTransition.findMany = ((args: { where?: { cause?: unknown } }) =>
    args?.where?.cause === cause
      ? Promise.reject(new Error('db down'))
      : original.call(db.workflowTransition, args as never)) as FindMany;
  try {
    return await fn();
  } finally {
    db.workflowTransition.findMany = original;
  }
}

describe('reads that fail', () => {
  test('keeps every conflict when the kept ids cannot be read', async () => {
    await keep();
    await savePlan();
    const evaluation = await failingReads('plan_decision_override', () =>
      evaluatePlanDecisions(taskId),
    );
    expect(evaluation.status).toBe('conflict');
  });

  test('records the keep without ids when the conflict history cannot be read', async () => {
    const evaluation = await evaluatePlanDecisions(taskId);
    if (evaluation.status !== 'conflict') throw new Error('expected conflict');
    const outcome = await failingReads('plan_decision_checked', () =>
      applyPlanDecisionAnswer({
        taskId,
        actor: 'user',
        selections: [{ questionId: 'PD1', selectedKey: 'keep' }],
        questionMeta: { planHash: evaluation.planHash, decisionsHash: evaluation.decisionsHash },
      }),
    );
    expect(outcome).toBe('override');
    const row = await db.workflowTransition.findFirst({
      where: { taskId, cause: 'plan_decision_override' },
    });
    expect(JSON.parse(row?.metadata ?? '{}').conflictDecisionIds).toBeUndefined();
    // The exact-match keep still holds for the very plan it was asked about.
    expect((await evaluatePlanDecisions(taskId)).status).toBe('pass');
  });
});
