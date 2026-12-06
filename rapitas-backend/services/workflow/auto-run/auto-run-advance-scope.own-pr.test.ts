/**
 * auto-run-advance-scope.own-pr.test
 *
 * A task's own open PR must not defer the task itself. 2026-12-07: 1813 and 1818
 * (urgent) went back to `todo` with their PRs still open after a failed CI-repair
 * push. Their plan files are exactly their PR's files, so the open-PR deferral
 * judged each one as overlapping its own PR and passed over them on every tick,
 * while lower-priority tasks took the slots.
 */
import { describe, test, expect, mock } from 'bun:test';
import type { PrismaClient } from '../../../generated/prisma-postgres';

const PR_FILES: Record<number, string[]> = {
  13: ['rapitas-backend/services/own.ts'],
  20: ['rapitas-backend/services/other.ts'],
};
mock.module('./open-pr-files-cache', () => ({
  getPrChangedFiles: mock(async (_cwd: string, pr: number) => PR_FILES[pr] ?? []),
  getCurrentCiWaitPrFiles: mock(async (_cwd: string, pr: number) => PR_FILES[pr] ?? []),
  getOpenAutoPrsForRepository: mock(async () => []),
}));
mock.module('../awaiting-ci-lookup', () => ({
  listAwaitingCi: mock(async () => []),
  readTaskAwaitingCi: async () => false,
  isTaskAwaitingCi: mock(async () => false),
  isQueueItemHandedBack: mock(async () => false),
}));
mock.module('../../observability', () => ({ logCycleEvent: () => {} }));

const PLANS: Record<number, string> = {
  1813: '- `rapitas-backend/services/own.ts`',
  2: '- `rapitas-backend/services/other.ts`',
};
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async (taskId: number) => PLANS[taskId] ?? null,
}));

const { buildScopeOverlapContext } = await import('./auto-run-advance-scope');
const { pickWithScopeOverlap } = await import('./auto-run-selection-pick');
const { openPrFilesExcept } = await import('./auto-run-scope-overlap');

const prisma = {
  theme: { findUnique: mock(async () => ({ workingDirectory: '/repo' })) },
  task: { findMany: async () => [] },
} as unknown as PrismaClient;

const OWN_PR = { prNumber: 13, linkedTaskId: 1813, createdAt: new Date(1_000) };
const OTHER_PR = { prNumber: 20, linkedTaskId: 1900, createdAt: new Date(2_000) };

describe('open-PR deferral ignores the candidate’s own PR', () => {
  test('the files of a task’s own PR are not counted against it, but still against others', async () => {
    const ctx = await buildScopeOverlapContext(prisma, 1, [OWN_PR, OTHER_PR]);
    expect(ctx).toBeDefined();
    expect(openPrFilesExcept(ctx!, 1813)).toEqual(['rapitas-backend/services/other.ts']);
    expect(openPrFilesExcept(ctx!, 2).sort()).toEqual([
      'rapitas-backend/services/other.ts',
      'rapitas-backend/services/own.ts',
    ]);
  });

  test('a todo task whose plan touches only its own open PR is picked, not deferred', async () => {
    const ctx = await buildScopeOverlapContext(prisma, 1, [OWN_PR, OTHER_PR]);
    const result = await pickWithScopeOverlap([{ id: 1813, status: 'todo' }], ctx);
    expect(result).toEqual({ found: true, taskId: 1813 });
  });

  test('another PR’s files still defer a candidate, and the next one is picked', async () => {
    const ctx = await buildScopeOverlapContext(prisma, 1, [OWN_PR, OTHER_PR]);
    const result = await pickWithScopeOverlap(
      [
        { id: 2, status: 'todo' },
        { id: 1813, status: 'todo' },
      ],
      ctx,
    );
    expect(result).toEqual({ found: true, taskId: 1813, deferred: [2] });
  });

  test('a PR with no linked task is counted against every candidate', async () => {
    const ctx = await buildScopeOverlapContext(prisma, 1, [
      { prNumber: 13, createdAt: new Date(1) },
    ]);
    expect(openPrFilesExcept(ctx!, 1813)).toEqual(['rapitas-backend/services/own.ts']);
  });
});
