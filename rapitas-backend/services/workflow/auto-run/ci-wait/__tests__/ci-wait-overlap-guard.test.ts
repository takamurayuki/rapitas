/**
 * ci-wait-overlap-guard.test
 *
 * Task 1554, example-table row 2 (Q1 answer B): a candidate whose plan
 * overlaps the PR of a task waiting for CI is never picked — not even by the
 * scope-overlap fallback that otherwise selects the head when every candidate
 * overlaps an open PR (task 573 B keeps that fallback for every other overlap).
 */
import { describe, test, expect } from 'bun:test';
import { selectNextTask } from '../../auto-run-selection';
import { blocksCiWaitOverlap, withCiWaitPrFiles } from '../ci-wait-overlap-guard';

const CI_FILE = 'rapitas-backend/services/workflow/workflow-runner.ts';
const OTHER_PR_FILE = 'rapitas-frontend/src/app/page.tsx';
const A = 1530; // waiting for CI, its PR touches CI_FILE

function db(candidates: Array<{ id: number }>) {
  return {
    userSettings: {
      findFirst: async () => ({ workflowDisabledGlobally: false, autoRunMaxConcurrency: 2 }),
    },
    task: {
      findMany: async () =>
        candidates.map((c) => ({
          id: c.id,
          status: 'todo',
          workflowStatus: 'plan_approved',
          priority: 'medium',
          createdAt: new Date(),
        })),
    },
    workflowQueueItem: { count: async () => 0, findMany: async () => [] },
  } as never;
}

const plans: Record<number, string[]> = { 1531: [CI_FILE], 1532: [OTHER_PR_FILE] };
const getPlanFiles = async (id: number) => plans[id] ?? [];

describe('CI 待ちの PR と重なる候補は、重なりのフォールバックでも選ばない', () => {
  test('重なる候補しかないとき、CI 待ちの PR と重なるなら選ばない', async () => {
    const result = await selectNextTask(db([{ id: 1531 }]), 49, 'priority', [], 0, null, {
      openPrFiles: [CI_FILE],
      ciWaitPrFiles: [CI_FILE],
      getPlanFiles,
    });
    expect(result.found).toBe(false);
  });

  test('CI 待ちでない PR とだけ重なるなら、従来どおり先頭を選ぶ（task 573 B）', async () => {
    const result = await selectNextTask(db([{ id: 1532 }]), 49, 'priority', [], 0, null, {
      openPrFiles: [OTHER_PR_FILE],
      ciWaitPrFiles: [],
      getPlanFiles,
    });
    expect(result).toMatchObject({ found: true, taskId: 1532 });
  });

  test('全員が重なるとき、CI 待ちと重ならない候補をフォールバックに使う', async () => {
    const result = await selectNextTask(
      db([{ id: 1531 }, { id: 1532 }]),
      49,
      'priority',
      [],
      0,
      null,
      { openPrFiles: [CI_FILE, OTHER_PR_FILE], ciWaitPrFiles: [CI_FILE], getPlanFiles },
    );
    expect(result).toMatchObject({ found: true, taskId: 1532 });
  });

  test('並列の門を通る経路のフォールバックでも、CI 待ちと重なる候補は選ばない', async () => {
    const accept = async () => ({ ok: true as const });
    const result = await selectNextTask(
      db([{ id: 1531 }]),
      49,
      'priority',
      [],
      0,
      null,
      { openPrFiles: [CI_FILE], ciWaitPrFiles: [CI_FILE], getPlanFiles },
      accept,
    );
    expect(result.found).toBe(false);
  });
});

describe('blocksCiWaitOverlap / withCiWaitPrFiles', () => {
  test('空・未設定では止めない', () => {
    expect(blocksCiWaitOverlap([CI_FILE], undefined)).toBe(false);
    expect(blocksCiWaitOverlap([CI_FILE], { ciWaitPrFiles: [] })).toBe(false);
    expect(blocksCiWaitOverlap([], { ciWaitPrFiles: [CI_FILE] })).toBe(false);
    expect(blocksCiWaitOverlap([CI_FILE], { ciWaitPrFiles: [CI_FILE] })).toBe(true);
  });

  test('CI 待ちのタスクの PR のファイルだけを集める', async () => {
    const ctx = await withCiWaitPrFiles(
      {} as never,
      { openPrFiles: [CI_FILE, OTHER_PR_FILE], getPlanFiles },
      [
        { prNumber: 1746, linkedTaskId: A },
        { prNumber: 1750, linkedTaskId: 1599 },
        { prNumber: 1751, linkedTaskId: null },
      ],
      {
        isAwaitingCi: async (_p, id) => id === A,
        changedFiles: async (pr) => (pr === 1746 ? [CI_FILE] : [OTHER_PR_FILE]),
        cwd: async () => '/repo',
      },
    );
    expect(ctx?.ciWaitPrFiles).toEqual([CI_FILE]);
  });

  test('文脈がない・照会に失敗したときは元の文脈のまま返す', async () => {
    expect(await withCiWaitPrFiles({} as never, undefined, [])).toBeUndefined();
    const base = { openPrFiles: [CI_FILE], getPlanFiles };
    const ctx = await withCiWaitPrFiles({} as never, base, [{ prNumber: 1, linkedTaskId: A }], {
      isAwaitingCi: async () => {
        throw new Error('db down');
      },
      changedFiles: async () => [],
      cwd: async () => '/repo',
    });
    expect(ctx).toEqual(base);
  });
});
