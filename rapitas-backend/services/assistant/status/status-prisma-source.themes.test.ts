/**
 * status-prisma-source themes tests (nav85)
 *
 * The real source's active-theme read carries the auto-run's own state —
 * status, processed count and last error — next to the slots, so the slots
 * lines can tell a paused theme from a running one. The database is a
 * stand-in that records what was selected.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

interface FindManyArgs {
  where?: unknown;
  select?: Record<string, unknown>;
  orderBy?: unknown;
}

let autoRuns: Array<Record<string, unknown>> = [];
let autoRunCalls: FindManyArgs[] = [];

const prismaStub = {
  themeAutoRun: {
    findMany: async (args: FindManyArgs) => {
      autoRunCalls.push(args);
      return autoRuns;
    },
  },
  theme: {
    findMany: async () => [
      { id: 1, name: 'rapitas' },
      { id: 2, name: 'docs' },
    ],
  },
};
mock.module('../../../config/database', () => ({
  prisma: prismaStub,
  ensureDatabaseConnection: async () => {},
}));

const { createPrismaStatusSource } = await import('./status-prisma-source');

beforeEach(() => {
  autoRuns = [];
  autoRunCalls = [];
});

describe('listActiveThemes', () => {
  test('selects status, processedCount and lastError, and returns them as stored', async () => {
    autoRuns = [
      {
        themeId: 1,
        status: 'paused',
        processedCount: 4,
        lastError: 'CI failed',
        currentTaskId: 1600,
        companionTasksJson: JSON.stringify([{ taskId: 1601 }]),
      },
      {
        themeId: 2,
        status: 'stopping',
        processedCount: 0,
        lastError: null,
        currentTaskId: null,
        companionTasksJson: null,
      },
    ];
    const got = await createPrismaStatusSource().listActiveThemes();
    expect(autoRunCalls[0].select).toMatchObject({
      status: true,
      processedCount: true,
      lastError: true,
    });
    expect(got).toEqual([
      {
        themeId: 1,
        themeName: 'rapitas',
        status: 'paused',
        processedCount: 4,
        lastError: 'CI failed',
        currentTaskId: 1600,
        companionTaskIds: [1601],
      },
      {
        themeId: 2,
        themeName: 'docs',
        status: 'stopping',
        processedCount: 0,
        lastError: null,
        currentTaskId: null,
        companionTaskIds: [],
      },
    ]);
  });

  test('still reads only the themes that are not idle', async () => {
    await createPrismaStatusSource().listActiveThemes();
    expect(autoRunCalls[0].where).toEqual({ status: { not: 'idle' } });
  });
});
