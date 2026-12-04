/**
 * late-fail-hold.test
 *
 * Task 1663: when an admitted failing verify.md cannot be bounced, the record
 * and a notification remain; when it is bounced, a queue item can run the repair.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  FAIL_REPORT,
  LATE_FAIL,
  PASS_REPORT,
  addRun,
  countCause,
  createVerifiedTask,
  db,
  readTask,
  readVerify,
  saveVerify,
} from './late-fail.fixture';

afterEach(async () => {
  await db.userSettings.deleteMany();
});

const notificationsFor = async (taskId: number) =>
  (await db.notification.findMany({ where: { type: 'blocked_escalation' } })).filter(
    (n) => JSON.parse(n.metadata ?? '{}').taskId === taskId,
  );

async function themeRun(status: string) {
  const theme = await db.theme.create({ data: { name: `t-${Math.random()}` } });
  await db.themeAutoRun.create({ data: { themeId: theme.id, enabled: true, status } });
  return theme;
}

describe('an admitted failure that cannot be bounced', () => {
  const held: Array<[string, () => Promise<Record<string, unknown>>]> = [
    ['a blocked task', async () => ({ status: 'blocked' })],
    ['a paused theme', async () => ({ themeId: (await themeRun('paused')).id })],
    ['a pending review hold', async () => ({ haltReason: 'awaiting_review_decision' })],
  ];
  for (const [name, setup] of held) {
    test(`${name}: recorded and notified, status stays verify_done`, async () => {
      const task = await createVerifiedTask(await setup());
      await addRun(task.id, 'workflow-verifier');

      const { body } = await saveVerify(task.id, FAIL_REPORT);

      expect(body.lateFailAdmitted).toBe(true);
      expect((await readTask(task.id)).workflowStatus).toBe('verify_done');
      expect(await countCause(task.id, LATE_FAIL)).toBe(1);
      expect(await countCause(task.id, 'verify_repair')).toBe(0);
      expect(await notificationsFor(task.id)).toHaveLength(1);
    });
  }

  test('an exhausted repair budget blocks the task and notifies', async () => {
    await db.userSettings.create({ data: { verifyRepairLimit: 1 } });
    const task = await createVerifiedTask();
    await db.workflowTransition.create({
      data: { taskId: task.id, toStatus: 'plan_approved', actor: 'system', cause: 'verify_repair' },
    });
    await addRun(task.id, 'workflow-verifier');

    await saveVerify(task.id, FAIL_REPORT);

    expect((await readTask(task.id)).status).toBe('blocked');
    expect(await countCause(task.id, LATE_FAIL)).toBe(1);
    expect(await countCause(task.id, 'verify_repair')).toBe(1);
    expect(await notificationsFor(task.id)).toHaveLength(1);
  });

  test('the record survives a failed verify.md write', async () => {
    const task = await createVerifiedTask();
    await addRun(task.id, 'workflow-verifier');
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_write BEFORE UPDATE ON "WorkflowFile" WHEN OLD."taskId" = ${task.id} BEGIN SELECT RAISE(ABORT, 'disk'); END`,
    );

    await expect(saveVerify(task.id, FAIL_REPORT)).rejects.toThrow();
    await db.$executeRawUnsafe('DROP TRIGGER fail_write');

    expect(await countCause(task.id, LATE_FAIL)).toBe(1);
    expect(await readVerify(task.id)).toBe(PASS_REPORT);
  });

  test('the completion receipt of the passing save is stale after a held failure', async () => {
    const { completeReviewedTask } =
      await import('../../../../../../services/workflow/requirement-replan-commit');
    const task = await createVerifiedTask({ haltReason: 'awaiting_review_decision' });
    await addRun(task.id, 'workflow-verifier');
    await saveVerify(task.id, FAIL_REPORT);

    const result = await completeReviewedTask(
      db as never,
      {
        taskId: task.id,
        executionId: null,
        evaluatedUpdatedAt: task.updatedAt,
        review: { snapshotDigest: 'x', verdict: { kind: 'no_mismatch', reason: 'passed' } },
      } as never,
      { cause: 'verify_passed' },
    );

    expect(result).toMatchObject({ committed: false, reason: 'stale_task' });
    expect((await readTask(task.id)).workflowStatus).toBe('verify_done');
  });

  test('a repair that throws leaves the record, the verify_done status and a notification', async () => {
    const task = await createVerifiedTask();
    await addRun(task.id, 'workflow-verifier');
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_repair BEFORE INSERT ON "WorkflowTransition" WHEN NEW."cause" = 'verify_repair' BEGIN SELECT RAISE(ABORT, 'disk'); END`,
    );

    await expect(saveVerify(task.id, FAIL_REPORT)).rejects.toThrow();
    await db.$executeRawUnsafe('DROP TRIGGER fail_repair');

    expect((await readTask(task.id)).workflowStatus).toBe('verify_done');
    expect(await countCause(task.id, LATE_FAIL)).toBe(1);
    expect(await notificationsFor(task.id)).toHaveLength(1);
  });

  test('unreadable execution records admit nothing', async () => {
    const task = await createVerifiedTask();
    await addRun(task.id, 'workflow-verifier');
    await db.$executeRawUnsafe('ALTER TABLE "AgentExecution" RENAME TO "AgentExecution_off"');

    await expect(saveVerify(task.id, FAIL_REPORT)).rejects.toThrow('Invalid workflow transition');
    await db.$executeRawUnsafe('ALTER TABLE "AgentExecution_off" RENAME TO "AgentExecution"');

    expect(await countCause(task.id, LATE_FAIL)).toBe(0);
    expect(await readVerify(task.id)).toBe(PASS_REPORT);
  });

  test('the JSON body shape is judged too, and an empty body admits nothing', async () => {
    const { judgeLateFailVerify } = await import('../admission');
    const task = await createVerifiedTask();
    const judge = (body: unknown) =>
      judgeLateFailVerify(task.id, { body, sourceHeader: 'operator' });

    expect(await judge({ content: FAIL_REPORT })).toEqual({ actor: 'system', source: 'operator' });
    for (const body of ['', {}, { content: null }, null]) expect(await judge(body)).toBeNull();
  });

  test('a task completed between the guard and the record is refused', async () => {
    const { recordLateFailVerify } = await import('../admission');
    const task = await createVerifiedTask({ status: 'done', workflowStatus: 'completed' });

    await expect(
      recordLateFailVerify(task.id, { actor: 'verifier', source: 'workflow-verifier' }),
    ).rejects.toThrow();
    expect(await countCause(task.id, LATE_FAIL)).toBe(0);
  });
});

describe('the repair is re-dispatched', () => {
  const activeItems = (taskId: number) =>
    db.workflowQueueItem.findMany({
      where: { taskId, status: { in: ['queued', 'running', 'waiting_approval'] } },
    });

  test('a ci_wait item goes back to queued at the entry phase', async () => {
    const theme = await themeRun('running');
    const task = await createVerifiedTask({ themeId: theme.id });
    const item = await db.workflowQueueItem.create({
      data: {
        taskId: task.id,
        themeId: theme.id,
        status: 'running',
        currentPhase: 'ci_wait',
        startedAt: new Date(),
        result: '{}',
      },
    });
    await addRun(task.id, 'workflow-verifier');

    await saveVerify(task.id, FAIL_REPORT);

    expect(await activeItems(task.id)).toMatchObject([
      {
        id: item.id,
        status: 'queued',
        currentPhase: 'plan_approved',
        startedAt: null,
        result: null,
      },
    ]);
  });

  test('with no item, exactly one is created, also when repeated', async () => {
    const theme = await themeRun('running');
    const task = await createVerifiedTask({ themeId: theme.id });
    await addRun(task.id, 'workflow-verifier');

    await saveVerify(task.id, FAIL_REPORT);
    const { requeueLateFailRepair } = await import('../requeue');
    await requeueLateFailRepair(task.id, 'plan_approved');

    expect(await activeItems(task.id)).toMatchObject([{ status: 'queued' }]);
  });

  test('a stopped theme gets no item', async () => {
    const theme = await themeRun('stopping');
    const task = await createVerifiedTask({ themeId: theme.id, workflowStatus: 'plan_approved' });
    const { requeueLateFailRepair } = await import('../requeue');
    await requeueLateFailRepair(task.id, 'plan_approved');
    expect(await activeItems(task.id)).toHaveLength(0);
  });
});
