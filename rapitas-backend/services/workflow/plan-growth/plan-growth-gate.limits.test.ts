/**
 * plan-growth-gate.limits.test
 *
 * The gate's limits on a real SQLite database (task 1622): no baseline passes,
 * the revision count carves (AC2), two carve-outs hold, an unreadable state
 * holds every approver but the UI (d6), concurrent checks carve once, and a
 * crashed filing is recovered by the next check.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  BASE,
  GROWN,
  ctl,
  db,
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

  test('the same grown version re-saved is carved twice, then held once', async () => {
    const taskId = await seed(plan(GROWN));
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('carved');
    await reopen(taskId);
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('carved');
    await reopen(taskId);
    expect(await evaluatePlanGrowth(taskId, system)).toEqual({
      verdict: 'hold',
      reason: 'replan_limit',
    });
    expect(await evaluatePlanGrowth(taskId, system)).toEqual({
      verdict: 'hold',
      reason: 'replan_limit',
    });
    expect(
      await db.workflowTransition.count({ where: { taskId, cause: 'plan_growth_hold' } }),
    ).toBe(1);
    expect(
      await db.task.count({
        where: { description: { startsWith: `範囲の切り出し元: #${taskId} / ` } },
      }),
    ).toBe(1);
  });

  test('AC2: a fourth distinct revision with one added file is carved; the third is not', async () => {
    const extra = 'rapitas-backend/services/c/c.ts';
    const taskId = await seed(plan([...BASE, extra], 'v1'));
    await writeWorkflowFile(taskId, 'plan', plan([...BASE, extra], 'v2'));
    await writeWorkflowFile(taskId, 'plan', plan([...BASE, extra], 'v3'));
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    await writeWorkflowFile(taskId, 'plan', plan([...BASE, extra], 'v4'));
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('carved');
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

  test('two concurrent checks carve once', async () => {
    const taskId = await seed(plan(GROWN));
    const results = await Promise.all([
      evaluatePlanGrowth(taskId, system),
      evaluatePlanGrowth(taskId, system),
    ]);
    expect(results.map((r) => r.verdict).sort()).toEqual(['carved', 'status_moved']);
    expect(
      await db.workflowTransition.count({ where: { taskId, cause: 'plan_growth_carved_out' } }),
    ).toBe(1);
  });

  test('a crashed filing is recovered by the next check, which passes on a narrowed plan', async () => {
    const taskId = await seed(plan(GROWN));
    ctl.failLinkOnce = true;
    expect(await evaluatePlanGrowth(taskId, system)).toEqual({
      verdict: 'carved',
      followUpTaskIds: [],
    });
    await writeWorkflowFile(taskId, 'plan', plan(BASE.slice(0, 10)));
    await reopen(taskId);
    expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
    const settled = await db.timelineEvent.count({
      where: { eventType: 'plan_growth_carve_settled', correlationId: `task_${taskId}` },
    });
    expect(settled).toBe(1);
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
