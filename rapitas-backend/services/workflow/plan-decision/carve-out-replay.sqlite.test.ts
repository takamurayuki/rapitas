/**
 * carve-out-replay.sqlite.test
 *
 * Task 1894: replays task 1888 on a real SQLite database through the real
 * gates — growth gate, artifact reuse, decision check, question. A requirement
 * review sends the task back, the plan grows by its own tests; before the fix
 * the growth was carved out, the old plan reused and the task parked at
 * plan_decision_conflict_question.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { aiClientStub } from '../../../tests/helpers/ai-client-stub';
import {
  BASE,
  db,
  dispose,
  evaluatePlanGrowth,
  plan,
  resetCtl,
  seed,
  system,
  writeWorkflowFile,
} from '../plan-growth/plan-growth-gate.test-setup';

afterAll(dispose);
beforeEach(resetCtl);

const PAUSE = 'plan_decision_conflict_question';
const EVIDENCE = [
  'rapitas-backend/services/w/a.test.ts',
  'rapitas-backend/services/w/b.test.ts',
  'rapitas-backend/services/w/c.sqlite.test.ts',
  'rapitas-backend/services/w/test-helper-x.ts',
  'rapitas-backend/scripts/ci-gate-tests.txt',
  'rapitas-backend/scripts/sqlite-compat-tests.txt',
];
// The judge sees a conflict exactly when a carve-out decision exists: the carve-out
// tells the planner not to touch the files the plan then lists.
mock.module('../../../utils/ai-client', () =>
  aiClientStub({
    sendAIMessage: async () => {
      const carved = await db.workflowTransition.count({
        where: { cause: 'plan_growth_carved_out' },
      });
      const conflicts =
        carved === 0
          ? []
          : [
              {
                decisionId: 'D2',
                decisionQuote: EVIDENCE[0],
                planQuote: EVIDENCE[0],
                kind: 'not_done',
                reason: 'the carved-out file is still in the plan',
              },
            ];
      return { content: JSON.stringify({ conflicts }), tokensUsed: 1 };
    },
  }),
);
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => null,
}));
const realValidator = { ...(await import('../phase-output-validator')) };
mock.module('../phase-output-validator', () => ({
  ...realValidator,
  isReusableArtifact: () => true,
}));

const { evaluatePlanDecisions } = await import('./plan-decision-gate');
const { applyPlanDecisionAnswer, raiseDecisionQuestion } = await import('./plan-decision-question');
const { reconcileStatusFromExistingArtifacts } = await import('../artifact-reuse-reconciler');

const transition = (taskId: number, cause: string, toStatus: string) =>
  db.workflowTransition.create({
    data: { taskId, fromStatus: 'in_progress', toStatus, actor: 'system', cause },
  });

/** A task approved once, bounced by the requirement review, whose plan then grew by its tests. */
async function seed1888() {
  const taskId = await seed(`${plan([...BASE, ...EVIDENCE])}\n`);
  await db.task.update({
    where: { id: taskId },
    data: { description: '## 決定事項\n- runner が CAS で claim してから 掃除 を実行する' },
  });
  await writeWorkflowFile(taskId, 'research', '# 調査\n本文');
  await transition(taskId, 'auto_approve_plan', 'plan_approved');
  await transition(taskId, 'requirement_evidence_replan', 'plan_created');
  return taskId;
}

/**
 * What an approval attempt does with the saved plan, in production order:
 * growth gate, then (if sent back) artifact reuse, then the decision check and
 * the question it raises.
 */
async function approvalAttempt(taskId: number): Promise<string> {
  const growth = await evaluatePlanGrowth(taskId, system);
  if (growth.verdict === 'carved') {
    const reuse = await reconcileStatusFromExistingArtifacts(taskId, 'research_done', true);
    if (reuse.status !== 'plan_created') return 'planner_reruns';
    await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'plan_created' } });
  }
  const evaluation = await evaluatePlanDecisions(taskId);
  if (evaluation.status === 'pass') return 'approved';
  if (evaluation.status === 'hold') return 'held';
  await raiseDecisionQuestion(taskId, evaluation);
  return 'asked';
}
const pauses = (taskId: number) => db.workflowTransition.count({ where: { taskId, cause: PAUSE } });

describe('task 1888 replay', () => {
  test('replays task 1888 without stopping on plan_decision_conflict_question', async () => {
    const taskId = await seed1888();
    expect(await approvalAttempt(taskId)).toBe('approved');
    expect(await pauses(taskId)).toBe(0);
    const row = await db.task.findUnique({ where: { id: taskId } });
    expect(row?.workflowStatus).toBe('plan_created');
    expect(
      await db.workflowTransition.count({ where: { taskId, cause: 'plan_growth_carved_out' } }),
    ).toBe(0);
  });

  test('a second attempt on the same task does not stop either', async () => {
    const taskId = await seed1888();
    await approvalAttempt(taskId);
    expect(await approvalAttempt(taskId)).toBe('approved');
    expect(await pauses(taskId)).toBe(0);
  });

  test('a carve-out that did happen holds the old plan back and a keep is not asked twice', async () => {
    const taskId = await seed1888();
    // The plan was judged consistent before the carve-out (task 1888, 15:40:47).
    expect((await evaluatePlanDecisions(taskId)).status).toBe('pass');
    // The supervisor kept the plan after a carve-out; its decision stays in the list.
    await db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_created',
        toStatus: 'research_done',
        actor: 'system',
        cause: 'plan_growth_carved_out',
        metadata: JSON.stringify({
          instruction: `次のファイルはこの計画では扱わず: ${EVIDENCE[0]}`,
        }),
      },
    });
    await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'research_done' } });
    expect(await reconcileStatusFromExistingArtifacts(taskId, 'research_done', true)).toEqual({
      status: 'research_done',
      advanced: false,
    });

    // The planner saves again; the conflict with the carve-out's decision is asked once.
    await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'plan_created' } });
    await writeWorkflowFile(taskId, 'plan', `${plan([...BASE, ...EVIDENCE])}\n(2)\n`);
    const asked = await evaluatePlanDecisions(taskId);
    if (asked.status !== 'conflict') throw new Error(`expected a conflict, got ${asked.status}`);
    await raiseDecisionQuestion(taskId, asked);
    expect(await pauses(taskId)).toBe(1);
    await applyPlanDecisionAnswer({
      taskId,
      actor: 'user',
      selections: [{ questionId: 'PD1', selectedKey: 'keep' }],
      questionMeta: { planHash: asked.planHash, decisionsHash: asked.decisionsHash },
    });

    // Saved again: answered, not asked a second time.
    await writeWorkflowFile(taskId, 'plan', `${plan([...BASE, ...EVIDENCE])}\n(3)\n`);
    expect((await evaluatePlanDecisions(taskId)).status).toBe('pass');
    expect(await pauses(taskId)).toBe(1);
  });
});
