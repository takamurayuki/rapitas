/**
 * theme-auto-run-scheduler.test-support.prisma-mocks
 *
 * The config / prisma / logger mock.module() doubles of the scheduler tests.
 * Split from theme-auto-run-scheduler.test-support.collaborator-mocks for the
 * file-size limit (task 1669).
 */
import { mock } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// NOTE: the start guards read the restart-wait file from the data dir; without an empty one these
// tests fail whenever the running server is waiting for a restart.
process.env.RAPITAS_DATA_DIR = mkdtempSync(join(tmpdir(), 'rapitas-scheduler-test-'));

// ---------------------------------------------------------------------------
// Silent logger (mirrors the shape used elsewhere: info/warn/error/debug)
// ---------------------------------------------------------------------------
export const mockLogWarn = mock(() => {});
const silentLogger = {
  info: () => {},
  warn: mockLogWarn,
  error: () => {},
  debug: () => {},
};

// ---------------------------------------------------------------------------
// prisma (config) mocks
// ---------------------------------------------------------------------------
export const mockTaskCount = mock(() => Promise.resolve(0));
export const mockTaskFindMany = mock(() => Promise.resolve([] as Array<{ id: number }>));
export const mockTaskUpdate = mock(() => Promise.resolve({}));
export const mockTaskFindUnique = mock(() =>
  Promise.resolve(null as { workflowStatus: string } | null),
);
export const mockQueueItemFindMany = mock(() => Promise.resolve([] as Array<{ id: number }>));
export const mockAgentExecutionFindMany = mock(() => Promise.resolve([] as Array<{ id: number }>));
export const mockThemeAutoRunUpdateMany = mock(() => Promise.resolve({ count: 0 }));
/** Themes the idle side resumed: the ids of its `status: 'running'` writes (task 1991). */
export const resumedThemes = (): number[] =>
  (mockThemeAutoRunUpdateMany.mock.calls as unknown[][])
    .map((call) => call[0] as { where: { themeId: number }; data: { status?: string } })
    .filter((write) => write.data.status === 'running')
    .map((write) => write.where.themeId);
export const mockThemeAutoRunCount = mock(() => Promise.resolve(0));
export const mockQueueItemFindFirst = mock(() =>
  Promise.resolve(null as { id: number; status: string; errorMessage: string | null } | null),
);
export const mockQueueItemUpdateMany = mock(() => Promise.resolve({ count: 0 }));
/** Counts `actor:'user'` transitions after a failure — the revival check. */
export const mockResumeTransition = mock(() => Promise.resolve<{ createdAt: Date } | null>(null));
export const mockTransitionCount = mock(() => Promise.resolve(0));
/** 承認保留判定の計画読取。既定では計画ファイルなし。 */
export const mockWorkflowFileFindFirst = mock(() =>
  Promise.resolve(null as { content: string | null } | null),
);
/** Resource-contention gate hold record (task 725) — default unused (gate off in tests). */
export const mockActivityLogCreate = mock(() => Promise.resolve({}));
/** UserSettings row for the idle-stop timer (task 784) — null → defaults (60 min armed). */
export const mockUserSettingsFindFirst = mock(() =>
  Promise.resolve(
    null as { idleStopMinutes?: number | null; selfRefillWindowStart?: string | null } | null,
  ),
);

/** Theme priorities read by the tick's ordering (task 1543) — [] → every theme is 0. */
export const mockThemeFindMany = mock((_args: { where: { id: { in: number[] } } }) =>
  Promise.resolve([] as Array<{ id: number; autoRunPriority: number }>),
);

/**
 * The blocked writer's revision read selects exactly these (the legacy one only `updatedAt`).
 * It must not consume a test's queued findUnique values.
 */
const isRevisionRead = (select?: Record<string, unknown>) => {
  const keys = Object.keys(select ?? {})
    .sort()
    .join(',');
  return keys === 'updatedAt' || keys === 'status,updatedAt,workflowStatus';
};

/** Set by the collaborator mocks to their recordTransition spy. */
let mockTransitionRow: unknown = async () => {};
export const observeTransitionRows = (spy: unknown) => {
  mockTransitionRow = spy;
};

const configMock = {
  prisma: {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> =>
      fn(configMock.prisma),
    userSettings: {
      findFirst: mockUserSettingsFindFirst,
    },
    theme: {
      findMany: mockThemeFindMany,
    },
    task: {
      count: mockTaskCount,
      findMany: mockTaskFindMany,
      // `select` only shapes the returned row, so suites assert the write itself without it.
      update: ({ select: _select, ...write }: Record<string, unknown>) =>
        (mockTaskUpdate as (args: unknown) => Promise<unknown>)(write),
      findUnique: (args: { select?: Record<string, unknown> }) =>
        isRevisionRead(args.select)
          ? Promise.resolve({
              updatedAt: new Date(0),
              status: 'in-progress',
              workflowStatus: 'in_progress',
            })
          : mockTaskFindUnique(),
    },
    themeAutoRun: {
      updateMany: mockThemeAutoRunUpdateMany,
      count: mockThemeAutoRunCount,
    },
    workflowQueueItem: {
      findFirst: mockQueueItemFindFirst,
      findMany: mockQueueItemFindMany,
      updateMany: mockQueueItemUpdateMany,
    },
    agentExecution: {
      findMany: mockAgentExecutionFindMany,
    },
    workflowTransition: {
      count: mockTransitionCount,
      findFirst: mockResumeTransition,
      // A reasoned hold writes its row through the transaction; observe it like a recorded row.
      create: async ({ data }: { data: { metadata?: string } }) =>
        (mockTransitionRow as (row: unknown) => Promise<void>)({
          ...data,
          metadata: JSON.parse(data.metadata ?? '{}'),
        }),
    },
    workflowFile: {
      findFirst: mockWorkflowFileFindFirst,
    },
    activityLog: {
      create: mockActivityLogCreate,
    },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
  getDbProvider: () => 'postgresql',
  getInsensitiveMode: () => ({}),
  getProjectRoot: () => '/tmp/rapitas-test',
  logger: silentLogger,
  createLogger: () => silentLogger,
};

mock.module('../../../config', () => configMock);
// 承認保留ヘルパーの直接importも同じDBモックに接続し、実DBへの読取を防ぐ。
mock.module('../../../config/database', () => ({
  prisma: configMock.prisma,
  ensureDatabaseConnection: configMock.ensureDatabaseConnection,
}));

mock.module('../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/rapitas-test/backend.log',
  logger: silentLogger,
  createLogger: () => silentLogger,
}));

/**
 * Drops `$transaction`, for suites of the selection path that has no transaction: the scheduler
 * picks its branch by whether the client has one. Call at the top of a test file.
 */
export function useNonTransactionalClient(): void {
  delete (configMock.prisma as { $transaction?: unknown }).$transaction;
}
