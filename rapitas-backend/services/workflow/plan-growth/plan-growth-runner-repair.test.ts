/** F2/F4: 実ランナーとSQLiteで承認境界・承認中の割り込みを確認する。 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import {
  BASE,
  GROWN,
  ctl,
  db,
  dispose,
  plan,
  resetCtl,
  writeWorkflowFile,
  origin,
  answer,
  reopen,
  allowedOf,
} from './plan-growth-gate.test-setup';

const decisions = { ...(await import('../plan-decision')) };
mock.module('../plan-decision', () => ({
  ...decisions,
  evaluatePlanDecisions: async () => ({ status: 'pass' }),
}));
const gate = { ...(await import('./plan-growth-gate')) };
let afterGate: null | (() => Promise<void>) = null;
mock.module('./plan-growth-gate', () => ({
  ...gate,
  evaluatePlanGrowth: async (...args: Parameters<typeof gate.evaluatePlanGrowth>) => {
    const result = await gate.evaluatePlanGrowth(...args);
    await afterGate?.();
    return result;
  },
}));
const { settlePlanCreated } = await import('../workflow-runner-plan-approval');
const step = (taskId: number) =>
  settlePlanCreated({ updateStatus: async () => null }, { id: 1, taskId }, () => {});
const status = async (taskId: number) =>
  (await db.task.findUniqueOrThrow({ where: { id: taskId } })).workflowStatus;
const approvals = (taskId: number) =>
  db.workflowTransition.findMany({ where: { taskId, toStatus: 'plan_approved' } });
async function initial() {
  const task = await db.task.create({
    data: {
      title: '範囲の拡張を止める',
      status: 'in-progress',
      workflowStatus: 'plan_created',
      autoApprovePlan: true,
    },
  });
  await writeWorkflowFile(task.id, 'plan', plan(BASE));
  return task.id;
}
afterAll(dispose);
beforeEach(() => {
  resetCtl();
  afterGate = null;
});

test('F2: 初回承認前のユーザー回答を次の拡張許可に流用しない', async () => {
  const taskId = await initial();
  await origin(taskId, 'question_resolved', answer('ユーザー選択'));
  expect(await step(taskId)).toBe('continue');
  expect(await status(taskId)).toBe('plan_approved');
  await writeWorkflowFile(taskId, 'plan', plan(GROWN));
  await reopen(taskId);
  await step(taskId);
  // NOTE: Not user_input: the earlier answer is before the approval boundary, so the growth is kept (task 1899).
  expect(await status(taskId)).toBe('plan_approved');
  expect((await allowedOf(taskId)).map((e) => JSON.parse(e.payload).basis)).toEqual([
    'growth_kept',
  ]);
  expect(await approvals(taskId)).toHaveLength(2);
});

test('F2: 再承認も境界となり、直前承認より後のユーザー入力だけ許可する', async () => {
  const taskId = await initial();
  await step(taskId);
  await origin(taskId, 'plan_revision_requested', {
    source: 'ユーザー',
    instruction: '次の変更を追加',
  });
  await writeWorkflowFile(taskId, 'plan', plan(GROWN));
  await reopen(taskId);
  await step(taskId);
  expect(await status(taskId)).toBe('plan_approved');
  expect(await allowedOf(taskId)).toHaveLength(1);
  await writeWorkflowFile(taskId, 'plan', plan([...GROWN, 'rapitas-backend/services/c/new.ts']));
  await reopen(taskId);
  await step(taskId);
  expect(await status(taskId)).toBe('plan_approved');
  expect((await allowedOf(taskId)).map((e) => JSON.parse(e.payload).basis)).toEqual([
    'user_input',
    'growth_kept',
  ]);
  expect(await approvals(taskId)).toHaveLength(3);
});

test('F4: 承認後の基準書き込みが失敗しても承認は成功し、承認境界は残る', async () => {
  const taskId = await initial();
  ctl.failBaselineWrite = true;
  expect(await step(taskId)).toBe('continue');
  expect(await status(taskId)).toBe('plan_approved');
  expect(
    await db.timelineEvent.count({
      where: { correlationId: `task_${taskId}`, eventType: 'plan_growth_baseline' },
    }),
  ).toBe(0);
  expect(await approvals(taskId)).toHaveLength(1);
});

test('F4: 増分ゲートの本文読出し後に版が更新されたら承認CASは失敗する', async () => {
  const taskId = await initial();
  afterGate = async () => {
    await db.task.update({
      where: { id: taskId },
      data: { updatedAt: new Date(Date.now() + 60_000) },
    });
  };
  expect(await step(taskId)).toBe('continue');
  expect(await status(taskId)).toBe('plan_created');
  expect(await approvals(taskId)).toHaveLength(0);
  expect(
    await db.timelineEvent.count({
      where: { correlationId: `task_${taskId}`, eventType: 'plan_growth_baseline' },
    }),
  ).toBe(0);
});
