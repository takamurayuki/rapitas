/**
 * auto-run-card-status — the 「要対応」 judgment reaches the recorder
 *
 * The card status read is where the judgment is computed; every picked task's
 * judgment must be handed to the recorder with the inputs it came from, or a
 * restart-time 要対応 leaves no trace (2026-12-08, 1848).
 */
import { describe, test, expect, mock } from 'bun:test';
import type { PrismaClient } from '../../generated/prisma-postgres';
import type { NextUpWaitInput, NextUpWaitReason } from './next-up-wait-reason';

const restartWaitStartedAt = Date.now() - 8 * 60_000;
mock.module('../scheduling/auto-restart-merged-code/restart-wait', () => ({
  getRestartWaitStartedAt: () => restartWaitStartedAt,
  isRestartWaitActive: () => true,
}));

const recorded: Array<{ input: NextUpWaitInput; reason: NextUpWaitReason | null }> = [];
mock.module('./next-up-needs-action-log', () => ({
  RESTART_WINDOW_MS: 10 * 60_000,
  createNeedsActionRecorder: () => () => undefined,
  recordNeedsActionJudgment: (input: NextUpWaitInput, reason: NextUpWaitReason | null) =>
    recorded.push({ input, reason }),
}));

const { attachAutoRunCardStatus } = await import('./auto-run-card-status');
type Row = import('./auto-run-card-status').TaskLikeForAutoRunCardStatus;

const devTheme = { isDevelopment: true, workingDirectory: 'C:/Projects/rapitas' };
const ago = (m: number) => new Date(Date.now() - m * 60_000);

const prisma = {
  themeAutoRun: {
    findMany: async () => [
      { themeId: 1, currentTaskId: 1819, companionTasksJson: JSON.stringify([{ taskId: 1806 }]) },
    ],
  },
  workflowQueueItem: {
    findMany: async ({ where }: { where: { status: { in: string[] } } }) =>
      [
        { taskId: 1819, status: 'queued', updatedAt: ago(25) },
        { taskId: 1806, status: 'running', updatedAt: ago(30) },
      ].filter((i) => where.status.in.includes(i.status)),
  },
  agentExecution: { findMany: async () => [] },
  userSettings: { findFirst: async () => ({ autoRunMaxConcurrency: 2 }) },
  task: { findMany: async () => [] },
  workflowTransition: { findFirst: async () => null },
} as unknown as PrismaClient;

const rows = (): Row[] => [
  { id: 1819, themeId: 1, parentId: null, status: 'todo', theme: devTheme },
  { id: 1806, themeId: 1, parentId: null, status: 'in-progress', theme: devTheme },
];

describe('attachAutoRunCardStatus records the 要対応 judgment', () => {
  test('each pick is recorded with its judgment and the restart wait it saw', async () => {
    recorded.length = 0;
    await attachAutoRunCardStatus(prisma, rows());
    const byTask = new Map(recorded.map((r) => [r.input.taskId, r]));
    expect([...byTask.keys()].sort()).toEqual([1806, 1819]);
    expect(byTask.get(1819)?.reason).toMatchObject({ kind: 'restart_wait', needsAction: true });
    expect(byTask.get(1819)?.input.restartWaitStartedAt).toBe(restartWaitStartedAt);
    expect(byTask.get(1819)?.input.ownItem?.status).toBe('queued');
    expect(byTask.get(1806)?.reason).toMatchObject({ kind: 'preparing', needsAction: true });
  });
});
