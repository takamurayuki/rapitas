/**
 * open-pr-files-cache.theme-query.test
 *
 * The theme-scoped open auto-PR query: which rows it reads, which it drops and
 * how it fails (tasks 573, 1061, 1683). gh and Prisma are stubbed. Split from
 * open-pr-files-cache.test.ts (file-size limit, task 1683).
 */
import { describe, it, expect, beforeEach, mock } from 'bun:test';
import {
  clearPrFilesCache,
  getOpenAutoPrsForTheme,
  getPrChangedFiles,
  type PrFilesDeps,
} from './open-pr-files-cache';
import type { PrismaClient } from '../../../generated/prisma-postgres';

describe('getOpenAutoPrsForTheme', () => {
  beforeEach(() => clearPrFilesCache());
  it("queries open PRs first, then which of their tasks are the theme's", async () => {
    const rows = [
      { prNumber: 358, linkedTaskId: 559 },
      { prNumber: 363, linkedTaskId: 563 },
    ];
    const findManyPr = mock().mockResolvedValue(rows);
    const findManyTask = mock().mockResolvedValue([{ id: 559 }, { id: 563 }]);
    const prisma = {
      task: { findMany: findManyTask },
      gitHubPullRequest: { findMany: findManyPr },
      theme: { findUnique: mock().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const prs = await getOpenAutoPrsForTheme(prisma, 7);
    expect(prs.map((p) => p.prNumber)).toEqual([358, 363]);
    expect(findManyPr).toHaveBeenCalledWith({
      where: { state: 'open', linkedTaskId: { not: null } },
      select: { prNumber: true, linkedTaskId: true, createdAt: true },
    });
    expect(findManyTask).toHaveBeenCalledWith({
      where: { themeId: 7, id: { in: [559, 563] } },
      select: { id: true },
    });
  });

  it("drops open PRs linked to a task outside the theme, keeping the PR query's order", async () => {
    const rows = [3, 1, 2].map((prNumber) => ({ prNumber, linkedTaskId: 500 + prNumber }));
    const prisma = {
      // Task 501 (PR 1) belongs to another theme.
      task: { findMany: mock().mockResolvedValue([{ id: 502 }, { id: 503 }]) },
      gitHubPullRequest: { findMany: mock().mockResolvedValue(rows) },
      theme: { findUnique: mock().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    expect((await getOpenAutoPrsForTheme(prisma, 7)).map((p) => p.prNumber)).toEqual([3, 2]);
  });

  it('removes confirmed closed/merged candidates and reuses files for scope checks', async () => {
    const rows = [1, 2, 3, 4].map((prNumber) => ({ prNumber, linkedTaskId: 559, createdAt: null }));
    const prisma = {
      task: { findMany: mock().mockResolvedValue([{ id: 559 }]) },
      gitHubPullRequest: { findMany: mock().mockResolvedValue(rows) },
      theme: { findUnique: mock().mockResolvedValue({ workingDirectory: '/repo' }) },
    } as unknown as PrismaClient;
    let calls = 0;
    const deps: PrFilesDeps = {
      now: () => 1,
      execGh: async (command) => {
        calls++;
        const number = Number(command.match(/pr view (\d+)/)?.[1]);
        if (number === 4) throw Error('network unavailable');
        return JSON.stringify({
          state: ['OPEN', 'CLOSED', 'MERGED'][number - 1],
          files: [{ path: 'active.ts' }],
        });
      },
    };
    expect((await getOpenAutoPrsForTheme(prisma, 7, deps)).map((pr) => pr.prNumber)).toEqual([
      1, 4,
    ]);
    expect(await getPrChangedFiles('/repo', 1, deps)).toEqual(['active.ts']);
    expect(await getPrChangedFiles('/repo', 2, deps)).toEqual([]);
    expect(calls).toBe(4);
  });

  it('no open PR → [] without querying tasks', async () => {
    const findManyTask = mock();
    const prisma = {
      task: { findMany: findManyTask },
      gitHubPullRequest: { findMany: mock().mockResolvedValue([]) },
    } as unknown as PrismaClient;
    expect(await getOpenAutoPrsForTheme(prisma, 7)).toEqual([]);
    expect(findManyTask).not.toHaveBeenCalled();
  });

  it('PR query error → [] (fail-open: selection must not stop)', async () => {
    const prisma = {
      task: { findMany: mock() },
      gitHubPullRequest: { findMany: mock().mockRejectedValue(new Error('db down')) },
    } as unknown as PrismaClient;
    expect(await getOpenAutoPrsForTheme(prisma, 7)).toEqual([]);
  });

  it('task query error → [] (fail-open: selection must not stop)', async () => {
    const findManyTask = mock().mockRejectedValue(new Error('db down'));
    const prisma = {
      task: { findMany: findManyTask },
      gitHubPullRequest: {
        findMany: mock().mockResolvedValue([{ prNumber: 1, linkedTaskId: 559 }]),
      },
    } as unknown as PrismaClient;
    expect(await getOpenAutoPrsForTheme(prisma, 7)).toEqual([]);
    expect(findManyTask).toHaveBeenCalledTimes(1);
  });

  it('excludes an exhausted PR whose head SHA matches the recorded park-time SHA', async () => {
    const rows = [{ prNumber: 1, linkedTaskId: 559, createdAt: null }];
    const prisma = {
      task: { findMany: mock().mockResolvedValue([{ id: 559 }]) },
      gitHubPullRequest: { findMany: mock().mockResolvedValue(rows) },
      theme: { findUnique: mock().mockResolvedValue({ workingDirectory: '/repo' }) },
      workflowTransition: {
        findFirst: mock().mockResolvedValue({
          cause: 'auto_merge_exhausted',
          metadata: JSON.stringify({ headSha: 'sha-parked' }),
          createdAt: new Date('2026-09-01T00:00:00Z'),
        }),
      },
    } as unknown as PrismaClient;
    const deps: PrFilesDeps = {
      now: () => 1,
      execGh: async () => JSON.stringify({ state: 'OPEN', files: [], headRefOid: 'sha-parked' }),
    };
    expect(await getOpenAutoPrsForTheme(prisma, 7, deps)).toEqual([]);
  });

  it('keeps an exhausted PR whose current head SHA differs from the park-time SHA (live retry)', async () => {
    const rows = [{ prNumber: 1, linkedTaskId: 559, createdAt: null }];
    const prisma = {
      task: { findMany: mock().mockResolvedValue([{ id: 559 }]) },
      gitHubPullRequest: { findMany: mock().mockResolvedValue(rows) },
      theme: { findUnique: mock().mockResolvedValue({ workingDirectory: '/repo' }) },
      workflowTransition: {
        findFirst: mock().mockResolvedValue({
          cause: 'auto_merge_exhausted',
          metadata: JSON.stringify({ headSha: 'sha-parked' }),
          createdAt: new Date('2026-09-01T00:00:00Z'),
        }),
      },
    } as unknown as PrismaClient;
    const deps: PrFilesDeps = {
      now: () => 1,
      execGh: async () => JSON.stringify({ state: 'OPEN', files: [], headRefOid: 'sha-new-push' }),
    };
    expect((await getOpenAutoPrsForTheme(prisma, 7, deps)).map((p) => p.prNumber)).toEqual([1]);
  });

  it('keeps a PR with no exhaustion mark', async () => {
    const rows = [{ prNumber: 1, linkedTaskId: 559, createdAt: null }];
    const prisma = {
      task: { findMany: mock().mockResolvedValue([{ id: 559 }]) },
      gitHubPullRequest: { findMany: mock().mockResolvedValue(rows) },
      theme: { findUnique: mock().mockResolvedValue({ workingDirectory: '/repo' }) },
      workflowTransition: { findFirst: mock().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const deps: PrFilesDeps = {
      now: () => 1,
      execGh: async () => JSON.stringify({ state: 'OPEN', files: [], headRefOid: 'sha-x' }),
    };
    expect((await getOpenAutoPrsForTheme(prisma, 7, deps)).map((p) => p.prNumber)).toEqual([1]);
  });

  it('drops an exhausted+head-matched PR alongside a separately CLOSED PR, keeping the rest', async () => {
    const rows = [
      { prNumber: 1, linkedTaskId: 559, createdAt: null }, // exhausted + head match → excluded
      { prNumber: 2, linkedTaskId: 560, createdAt: null }, // CLOSED → excluded (existing filter)
      { prNumber: 3, linkedTaskId: 561, createdAt: null }, // normal open → kept
    ];
    const prisma = {
      task: { findMany: mock().mockResolvedValue([{ id: 559 }, { id: 560 }, { id: 561 }]) },
      gitHubPullRequest: { findMany: mock().mockResolvedValue(rows) },
      theme: { findUnique: mock().mockResolvedValue({ workingDirectory: '/repo' }) },
      workflowTransition: {
        findFirst: mock(async ({ where }: { where: { taskId: number } }) => {
          if (where.taskId === 559) {
            return {
              cause: 'auto_merge_exhausted',
              metadata: JSON.stringify({ headSha: 'sha-parked' }),
              createdAt: new Date('2026-09-01T00:00:00Z'),
            };
          }
          return null;
        }),
      },
    } as unknown as PrismaClient;
    const deps: PrFilesDeps = {
      now: () => 1,
      execGh: async (command) => {
        const number = Number(command.match(/pr view (\d+)/)?.[1]);
        if (number === 1) return JSON.stringify({ state: 'OPEN', headRefOid: 'sha-parked' });
        if (number === 2) return JSON.stringify({ state: 'CLOSED', headRefOid: 'sha-closed' });
        return JSON.stringify({ state: 'OPEN', headRefOid: 'sha-open' });
      },
    };
    expect((await getOpenAutoPrsForTheme(prisma, 7, deps)).map((p) => p.prNumber)).toEqual([3]);
  });

  it('caps parallel gh calls instead of firing one per open PR (2026-09-18/19 incident: 57 open PRs fired 57 simultaneous `gh` processes on one cache refresh)', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      prNumber: i + 1,
      linkedTaskId: 559,
      createdAt: null,
    }));
    const prisma = {
      task: { findMany: mock().mockResolvedValue([{ id: 559 }]) },
      gitHubPullRequest: { findMany: mock().mockResolvedValue(rows) },
      theme: { findUnique: mock().mockResolvedValue({ workingDirectory: '/repo' }) },
    } as unknown as PrismaClient;

    let inFlight = 0;
    let maxInFlight = 0;
    const deps: PrFilesDeps = {
      now: () => 1,
      execGh: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return JSON.stringify({ state: 'OPEN', files: [] });
      },
    };

    await getOpenAutoPrsForTheme(prisma, 7, deps);
    // Default cap (RAPITAS_PR_FILES_CACHE_CONCURRENCY unset → 4): far below
    // the 20 PRs queried, proving they were NOT all fired at once.
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThan(1); // still runs some in parallel, not fully serial
  });
});
