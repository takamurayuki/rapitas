/**
 * ci-wait-dependency.test
 *
 * Task 1554 F4: a queue item released for CI ends as `completed` (awaiting_ci) while its
 * task is open; a task depending on it must not be dequeued until that task is done.
 * Run on its own: bun's mock.module is process-global.
 */
import { expect, mock, test } from 'bun:test';

const a = {
  id: 1,
  taskId: 1530,
  orchestraSessionId: 9,
  status: 'completed',
  currentPhase: 'awaiting_ci',
};
let doneTaskIds: number[] = [];
type CountArgs = { where: { taskId: { in: number[] }; status: string; currentPhase: string } };
const prisma = {
  workflowQueueItem: {
    count: async ({ where }: CountArgs) =>
      where.taskId.in.includes(a.taskId) &&
      where.status === a.status &&
      where.currentPhase === a.currentPhase
        ? 1
        : 0,
  },
  task: { findMany: async () => doneTaskIds.map((id) => ({ id })) },
};
mock.module('../../../../../config', () => ({ prisma }));

const { hasUnfinishedCiWaitDependency } = await import('../ci-wait-dependency');

test('a dependency released for CI whose task is open keeps the dependent waiting', async () => {
  doneTaskIds = [];
  expect(await hasUnfinishedCiWaitDependency([1530], 9)).toBe(true);
});

test('once the dependency task is done the dependent is free', async () => {
  doneTaskIds = [1530];
  expect(await hasUnfinishedCiWaitDependency([1530], 9)).toBe(false);
});

test('a dependency without a CI-wait release is not this module concern', async () => {
  doneTaskIds = [];
  expect(await hasUnfinishedCiWaitDependency([777], 9)).toBe(false);
});
