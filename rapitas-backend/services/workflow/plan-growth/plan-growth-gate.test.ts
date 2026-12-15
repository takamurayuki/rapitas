/**
 * plan-growth-gate.test
 *
 * Who may widen a plan, on a real SQLite database (task 1622, d2, d7): a
 * person's UI approval and a person's or the supervisor's (operator) input
 * allow the growth, a purpose defect allows it with its reason recorded (AC3);
 * a delegated or automatic input, an operator approval, or an unknown verdict
 * keeps it on the plan as a plan_growth_kept record, never as a carved-out task (task 1899).
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  GROWN,
  allowedOf,
  answer,
  ctl,
  db,
  dispose,
  evaluatePlanGrowth,
  origin,
  plan,
  reopen,
  resetCtl,
  seed,
  system,
  keptOf,
  carvedTasksOf,
} from './plan-growth-gate.test-setup';

afterAll(dispose);
beforeEach(resetCtl);

describe('who widened the plan (d2, d7)', () => {
  const cases: { name: string; cause: string; meta: Record<string, unknown>; pass: boolean }[] = [
    {
      name: 'a user answer passes',
      cause: 'question_resolved',
      meta: answer('ユーザー選択'),
      pass: true,
    },
    {
      name: 'an operator answer passes',
      cause: 'question_resolved',
      meta: answer('オペレーター代理回答'),
      pass: true,
    },
    {
      name: 'a delegated Rapi answer carves',
      cause: 'question_resolved',
      meta: answer('ラピの委任回答'),
      pass: false,
    },
    {
      name: 'an operator keep without a kept-version record carves',
      cause: 'question_resolved',
      meta: {
        ...answer('オペレーター代理回答'),
        selections: [{ questionId: 'PD1', selectedKey: 'keep' }],
      },
      pass: false,
    },
    {
      name: 'an auto-adopted answer carves',
      cause: 'question_resolved',
      meta: answer('推奨案の自動採用（無応答タイムアウト）'),
      pass: false,
    },
    {
      name: 'an unlabelled answer carves',
      cause: 'question_resolved',
      meta: answer(),
      pass: false,
    },
    {
      name: 'a user revise-plan passes',
      cause: 'plan_revision_requested',
      meta: { source: 'ユーザー', instruction: 'b も' },
      pass: true,
    },
    {
      name: 'an operator revise-plan passes',
      cause: 'plan_revision_requested',
      meta: { source: 'オペレーター', instruction: 'b も' },
      pass: true,
    },
    {
      name: 'a delegated Rapi revision carves',
      cause: 'plan_revision_requested',
      meta: { source: 'ラピの委任回答', instruction: 'b も' },
      pass: false,
    },
    {
      name: 'an unlabelled revision carves',
      cause: 'plan_revision_requested',
      meta: { instruction: 'b も' },
      pass: false,
    },
    {
      name: 'an auto-adopted revision carves',
      cause: 'plan_revision_requested',
      meta: { source: 'システム（自動採用）', instruction: 'b も' },
      pass: false,
    },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const taskId = await seed(plan(GROWN));
      await origin(taskId, c.cause, c.meta);
      const v = await evaluatePlanGrowth(taskId, system);
      expect(v.verdict).toBe('pass');
      const [row] = await allowedOf(taskId);
      if (c.pass) {
        expect(JSON.parse(row.payload)).toMatchObject({
          basis: 'user_input',
          files: GROWN.slice(20),
        });
        expect(await keptOf(taskId)).toHaveLength(0); // a person's input is not counted
      } else {
        expect(JSON.parse(row.payload).basis).toBe('growth_kept');
        expect(await keptOf(taskId)).toHaveLength(1);
      }
      expect(await carvedTasksOf(taskId)).toBe(0);
    });
  }

  test('with mixed inputs the latest decides', async () => {
    const a = await seed(plan(GROWN));
    await origin(a, 'question_resolved', answer('ユーザー選択'));
    await origin(a, 'plan_revision_requested', {
      source: 'システム（自動採用）',
      instruction: 'x',
    });
    expect((await evaluatePlanGrowth(a, system)).verdict).toBe('pass');
    expect(await keptOf(a)).toHaveLength(1);
    const b = await seed(plan(GROWN));
    await origin(b, 'question_resolved', answer('推奨案の自動採用（無応答タイムアウト）'));
    await origin(b, 'plan_revision_requested', { source: 'オペレーター', instruction: 'x' });
    expect((await evaluatePlanGrowth(b, system)).verdict).toBe('pass');
  });

  test('an input before the last approval is not the origin', async () => {
    const taskId = await seed(plan(GROWN));
    await origin(taskId, 'question_resolved', answer('ユーザー選択'));
    await db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_created',
        toStatus: 'plan_approved',
        actor: 'system',
        cause: 'auto_approve_plan',
      },
    });
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    expect(await keptOf(taskId)).toHaveLength(1);
  });

  test('passes a grown plan without carving it out, and records the added files in the transition metadata', async () => {
    const taskId = await seed(plan(GROWN));
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    expect(await carvedTasksOf(taskId)).toBe(0);
    const [row] = await keptOf(taskId);
    expect(JSON.parse(row.metadata ?? '{}')).toMatchObject({
      addedFiles: GROWN.slice(20),
      keptIndex: 1,
    });
  });

  test('a UI approval passes after the kept limit; an operator approval keeps the growth', async () => {
    const taskId = await seed(plan(GROWN));
    expect(
      (await evaluatePlanGrowth(taskId, { approver: 'operator', redispatch: false })).verdict,
    ).toBe('pass');
    expect(await keptOf(taskId)).toHaveLength(1);
    await reopen(taskId);
    await evaluatePlanGrowth(taskId, system);
    await reopen(taskId);
    expect((await evaluatePlanGrowth(taskId, { approver: 'ui', redispatch: false })).verdict).toBe(
      'pass',
    );
    // The files are already allowed by the kept growth, so nothing is left to approve.
    expect(await keptOf(taskId)).toHaveLength(1);
  });
});

describe('purpose defect (AC3)', () => {
  test('a purpose defect is allowed with its reason recorded, and judged once per version', async () => {
    ctl.verdict = 'purpose_defect';
    const taskId = await seed(plan(GROWN));
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    const judged = await db.timelineEvent.findMany({
      where: { eventType: 'plan_growth_judged', correlationId: `task_${taskId}` },
    });
    expect(JSON.parse(judged[0].payload)).toMatchObject({
      verdict: 'purpose_defect',
      reason: '理由: purpose_defect',
    });
    const [allowed] = await allowedOf(taskId);
    expect(JSON.parse(allowed.payload)).toMatchObject({
      basis: 'purpose_defect',
      reason: '理由: purpose_defect',
    });
    // Allowed files are no longer growth: no second judgement.
    await evaluatePlanGrowth(taskId, system);
    expect(ctl.aiCalls).toBe(1);
  });

  test('an unknown verdict is kept on the plan', async () => {
    ctl.verdict = 'something else';
    const taskId = await seed(plan(GROWN));
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    expect(await keptOf(taskId)).toHaveLength(1);
    const judged = await db.timelineEvent.findFirstOrThrow({
      where: { eventType: 'plan_growth_judged', correlationId: `task_${taskId}` },
    });
    expect(JSON.parse(judged.payload).verdict).toBe('unknown');
  });
});
