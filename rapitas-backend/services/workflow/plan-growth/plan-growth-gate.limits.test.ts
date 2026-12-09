/**
 * plan-growth-gate.limits.test
 *
 * The gate's limits on a real SQLite database (task 1622): no baseline passes,
 * the revision count keeps the growth (AC2, task 1899), kept growths and carve-outs
 * total two before it holds, an unreadable state
 * holds every approver but the UI (d6), concurrent checks keep the growth once, and a
 * crashed filing is recovered by the next check.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  BASE,
  GROWN,
  ctl,
  db,
  keptOf,
  carvedTasksOf,
  dispose,
  evaluatePlanGrowth,
  plan,
  reopen,
  resetCtl,
  seed,
  system,
  writeWorkflowFile,
} from './plan-growth-gate.test-setup';

afterAll(dispose);
beforeEach(resetCtl);

describe('limits, revisions and failures', () => {
  test('no baseline passes', async () => {
    const task = await db.task.create({
      data: { title: 't', status: 'in-progress', workflowStatus: 'plan_created' },
    });
    await writeWorkflowFile(task.id, 'plan', plan(GROWN));
    expect(await evaluatePlanGrowth(task.id, system)).toMatchObject({ verdict: 'pass' });
  });

  const growth = (n: number) =>
    plan(
      [...BASE, ...Array.from({ length: 6 }, (_, i) => `rapitas-backend/services/g${n}/g${i}.ts`)],
      `v${n}`,
    );
  const carveRow = (taskId: number, seq: number) =>
    db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_created',
        toStatus: 'research_done',
        actor: 'system',
        cause: 'plan_growth_carved_out',
        metadata: JSON.stringify({ seq, newFiles: [], addedFiles: [`old${seq}.ts`] }),
      },
    });

  test('passes when the total is one, holds at one of each (carve-out + kept)', async () => {
    const taskId = await seed(growth(1));
    await carveRow(taskId, 1);
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    expect(await keptOf(taskId)).toHaveLength(1);
    await writeWorkflowFile(taskId, 'plan', growth(2));
    expect(await evaluatePlanGrowth(taskId, system)).toEqual({
      verdict: 'hold',
      reason: 'replan_limit',
    });
  });

  test('holds at two kept growths and records the hold once', async () => {
    const taskId = await seed(growth(1));
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    await writeWorkflowFile(taskId, 'plan', growth(2));
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    await writeWorkflowFile(taskId, 'plan', growth(3));
    const held = { verdict: 'hold', reason: 'replan_limit' };
    expect(await evaluatePlanGrowth(taskId, system)).toEqual(held);
    expect(await evaluatePlanGrowth(taskId, system)).toEqual(held);
    expect(await keptOf(taskId)).toHaveLength(2);
    expect(
      await db.workflowTransition.count({ where: { taskId, cause: 'plan_growth_hold' } }),
    ).toBe(1);
    expect(await carvedTasksOf(taskId)).toBe(0);
  });

  test('holds at two existing carve-outs', async () => {
    const taskId = await seed(growth(1));
    await carveRow(taskId, 1);
    await carveRow(taskId, 2);
    expect(await evaluatePlanGrowth(taskId, system)).toEqual({
      verdict: 'hold',
      reason: 'replan_limit',
    });
    expect(await keptOf(taskId)).toHaveLength(0);
  });

  test('does not count the same sha twice', async () => {
    const taskId = await seed(plan(GROWN));
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    await reopen(taskId);
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    expect(await keptOf(taskId)).toHaveLength(1);
  });

  test('rewrites the allowance when only the kept record exists', async () => {
    const taskId = await seed(plan(GROWN));
    await evaluatePlanGrowth(taskId, system);
    await db.timelineEvent.deleteMany({
      where: { eventType: 'plan_growth_allowed', correlationId: `task_${taskId}` },
    });
    await reopen(taskId);
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    expect(await keptOf(taskId)).toHaveLength(1);
    expect(
      await db.timelineEvent.count({
        where: { eventType: 'plan_growth_allowed', correlationId: `task_${taskId}` },
      }),
    ).toBe(1);
  });

  test('AC2: a fourth distinct revision with one added file is kept as a growth; the third is not', async () => {
    const extra = 'rapitas-backend/services/c/c.ts';
    const taskId = await seed(plan([...BASE, extra], 'v1'));
    await writeWorkflowFile(taskId, 'plan', plan([...BASE, extra], 'v2'));
    await writeWorkflowFile(taskId, 'plan', plan([...BASE, extra], 'v3'));
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    expect(await keptOf(taskId)).toHaveLength(0);
    await writeWorkflowFile(taskId, 'plan', plan([...BASE, extra], 'v4'));
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    expect(await keptOf(taskId)).toHaveLength(1);
  });

  test('an unreadable state holds the system and operator but not the UI', async () => {
    const taskId = await seed(plan(GROWN));
    ctl.failGrowthRead = true;
    expect(await evaluatePlanGrowth(taskId, system)).toEqual({
      verdict: 'hold',
      reason: 'unreadable',
    });
    expect(await evaluatePlanGrowth(taskId, { approver: 'operator', redispatch: false })).toEqual({
      verdict: 'hold',
      reason: 'unreadable',
    });
    expect((await evaluatePlanGrowth(taskId, { approver: 'ui', redispatch: false })).verdict).toBe(
      'pass',
    );
  });

  test('a task not at plan_created is status_moved for the system', async () => {
    const taskId = await seed(plan(GROWN), 'plan_approved');
    expect(await evaluatePlanGrowth(taskId, system)).toEqual({ verdict: 'status_moved' });
  });

  test('two concurrent checks keep the growth once', async () => {
    const taskId = await seed(plan(GROWN));
    const results = await Promise.all([
      evaluatePlanGrowth(taskId, system),
      evaluatePlanGrowth(taskId, system),
    ]);
    expect(results.map((r) => r.verdict)).toEqual(['pass', 'pass']);
    expect(await keptOf(taskId)).toHaveLength(1);
  });

  test('holds when the kept record cannot be written', async () => {
    const taskId = await seed(plan(GROWN));
    ctl.failKeptWrite = true;
    expect(await evaluatePlanGrowth(taskId, system)).toEqual({
      verdict: 'hold',
      reason: 'unreadable',
    });
    expect(await keptOf(taskId)).toHaveLength(0);
  });

  test('a missing task passes a UI approval and is status_moved for the others', async () => {
    expect(await evaluatePlanGrowth(987_654, { approver: 'ui', redispatch: false })).toEqual({
      verdict: 'pass',
      content: null,
    });
    expect(await evaluatePlanGrowth(987_654, { approver: 'operator', redispatch: false })).toEqual({
      verdict: 'status_moved',
    });
    expect(await evaluatePlanGrowth(987_654, system)).toEqual({ verdict: 'status_moved' });
  });
});
