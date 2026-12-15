/** 切り出し途中の停止、回収との競合、基準の重複を実 SQLite で確認する。 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import {
  BASE,
  GROWN,
  db,
  dispose,
  evaluatePlanGrowth,
  plan,
  reopen,
  resetCtl,
  seed,
  system,
  writeWorkflowFile,
  ctl,
} from './plan-growth-gate.test-setup';
const { recoverPendingCarveOuts, carveOutGrowth } = await import('./plan-carve-out');
const { readGrowthState } = await import('./plan-baseline');
const { eligibleTopLevelTodoWhere } = await import('../auto-run/auto-run-eligibility');

const mutations = { ...(await import('../../task/task-mutations')) };
let stopAfterCreate = false;
mock.module('../../task/task-mutations', () => ({
  ...mutations,
  createTask: async (...args: Parameters<typeof mutations.createTask>) => {
    const created = await mutations.createTask(...args);
    if (stopAfterCreate) throw new Error('作成後・依存登録前に停止');
    return created;
  },
}));
afterAll(dispose);
beforeEach(() => {
  resetCtl();
  stopAfterCreate = false;
});

const followUps = (taskId: number) =>
  db.task.findMany({
    where: { description: { startsWith: `範囲の切り出し元: #${taskId} / ` } },
  });

// NOTE: The gate no longer carves out (task 1899); records written earlier must still be recovered, so they are filed directly.
async function legacyCarve(taskId: number): Promise<void> {
  const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
  await carveOutGrowth({
    taskId,
    fromStatus: task.workflowStatus ?? 'plan_created',
    expectedUpdatedAt: task.updatedAt,
    sha256: 'legacy',
    baselineFiles: BASE,
    addedFiles: GROWN.slice(20),
    origin: { kind: 'none', label: null, text: '' },
    redispatch: false,
    language: 'ja',
  });
}

test('F1: 作成直後に停止しても依存のない後続は選定できず、回収で依存が付く', async () => {
  const taskId = await seed(plan(GROWN));
  const theme = await db.theme.create({ data: { name: '作成時除外' } });
  await db.task.update({ where: { id: taskId }, data: { themeId: theme.id, workspaceId: 77 } });
  stopAfterCreate = true;
  await legacyCarve(taskId).catch(() => {});
  const [followUp] = await followUps(taskId);
  expect(followUp).toBeDefined();
  expect(await db.taskDependency.count({ where: { taskId: followUp.id } })).toBe(0);
  expect(
    await db.task.count({ where: eligibleTopLevelTodoWhere(theme.id, { id: followUp.id }) }),
  ).toBe(0);
  expect(followUp.autoRunExcluded).toBe(true);
  expect(followUp.workspaceId).toBe(77);
  stopAfterCreate = false;
  expect(await recoverPendingCarveOuts(taskId)).toBe(1);
  expect(await followUps(taskId)).toHaveLength(1);
  expect(
    await db.taskDependency.count({ where: { taskId: followUp.id, dependsOnTaskId: taskId } }),
  ).toBe(1);
  expect((await db.task.findUniqueOrThrow({ where: { id: followUp.id } })).autoRunExcluded).toBe(
    false,
  );
});

test('F4: 回収と別の版のゲートが同時に動いても起票と完了記録は1件', async () => {
  const taskId = await seed(plan(GROWN));
  ctl.failLinkOnce = true;
  await legacyCarve(taskId);
  await writeWorkflowFile(taskId, 'plan', plan(BASE));
  await reopen(taskId);
  const [recovered, result] = await Promise.all([
    recoverPendingCarveOuts(taskId),
    evaluatePlanGrowth(taskId, system),
  ]);
  expect(recovered).toBe(1);
  expect(result.verdict).toBe('pass');
  const [followUp] = await followUps(taskId);
  expect(await followUps(taskId)).toHaveLength(1);
  expect(await db.taskDependency.count({ where: { taskId: followUp.id } })).toBe(1);
  expect(
    await db.timelineEvent.count({
      where: { correlationId: `task_${taskId}`, eventType: 'plan_growth_carve_settled' },
    }),
  ).toBe(1);
});

test('F4: 基準が同じ時刻に2行あっても最古のイベントを使う', async () => {
  const taskId = await seed(plan(GROWN));
  const first = await db.timelineEvent.findFirstOrThrow({
    where: { correlationId: `task_${taskId}`, eventType: 'plan_growth_baseline' },
  });
  await db.timelineEvent.create({
    data: {
      correlationId: first.correlationId,
      eventType: first.eventType,
      actorType: 'system',
      createdAt: first.createdAt,
      payload: JSON.stringify({ files: GROWN, sha256: '後発の基準' }),
    },
  });
  expect((await readGrowthState(taskId)).baseline?.files).toEqual(BASE);
  expect((await evaluatePlanGrowth(taskId, system)).verdict).toBe('pass');
});
