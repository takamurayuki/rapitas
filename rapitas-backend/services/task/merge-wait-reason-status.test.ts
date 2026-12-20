/**
 * merge-wait-reason-status.test
 *
 * The task list (attachAutoRunCardStatus) marks a task whose merge is held because auto-run is
 * off (task 2074).
 */
import { describe, expect, test } from 'bun:test';
import type { PrismaClient } from '../../generated/prisma-postgres';
import { attachAutoRunCardStatus, type TaskLikeForAutoRunCardStatus } from './auto-run-card-status';

const theme = { isDevelopment: true, workingDirectory: 'C:/Projects/rapitas' };

function prismaWith(reason: string, opts: { failRead?: boolean; status?: string } = {}) {
  return {
    themeAutoRun: {
      findMany: async () => [],
      findFirst: async () => ({ enabled: false, status: opts.status ?? 'idle' }),
    },
    task: {
      findMany: async () => [],
      findUnique: async () => {
        if (opts.failRead) throw new Error('db down');
        return { status: 'in-progress', workflowStatus: 'verify_done', themeId: 1 };
      },
    },
    workflowTransition: {
      findFirst: async () => ({ cause: 'auto_merge_held', metadata: JSON.stringify({ reason }) }),
    },
  } as unknown as PrismaClient;
}

const parked = (
  over: Partial<TaskLikeForAutoRunCardStatus> = {},
): TaskLikeForAutoRunCardStatus => ({
  id: 5,
  themeId: 1,
  parentId: null,
  status: 'in-progress',
  workflowStatus: 'verify_done',
  theme,
  ...over,
});

describe('attachAutoRunCardStatus — held merge', () => {
  test('attachAutoRunCardStatus marks a merge held by auto-run off', async () => {
    const [task] = await attachAutoRunCardStatus(prismaWith('auto_run_off:disabled'), [parked()]);
    expect(task.autoRunMergeHeld).toBe(true);
  });

  test('marks a nested subtask', async () => {
    const [task] = await attachAutoRunCardStatus(prismaWith('auto_run_off:disabled'), [
      { id: 4, themeId: 1, parentId: null, status: 'todo', subtasks: [parked({ parentId: 4 })] },
    ]);
    expect(task.autoRunMergeHeld).toBeUndefined();
    expect(task.subtasks?.[0].autoRunMergeHeld).toBe(true);
  });

  test.each([
    ['another hold reason', prismaWith('review_hold'), {}],
    ['the read fails', prismaWith('auto_run_off:disabled', { failRead: true }), {}],
    ['the task has no theme', prismaWith('auto_run_off:disabled'), { themeId: null }],
    ['the task is done', prismaWith('auto_run_off:disabled'), { status: 'done' }],
  ])('leaves it unmarked when %s', async (_name, prisma, over) => {
    const [task] = await attachAutoRunCardStatus(prisma, [parked(over)]);
    expect(task.autoRunMergeHeld).toBeUndefined();
  });
});
