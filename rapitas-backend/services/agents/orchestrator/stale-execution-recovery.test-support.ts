/**
 * stale-execution-recovery.test-support
 *
 * Test-only: the module mocks, Prisma stub and context builder shared by the
 * recoverStaleExecutions() test files. Not a test.
 *
 * NOTE: Import this before the module under test — mock.module must be installed first.
 */
import { mock } from 'bun:test';
import type { OrchestratorContext } from './types';

// ── Module-level mocks（import 前に宣言） ──────────────────────────────────────
// NOTE: mock.module はプロセスグローバル。実モジュールの全エクスポートを
// ミラーする（一部だけ返すと他テストの import で "export not found" になる）。

export const sharedLogger = {
  info: mock(() => {}),
  warn: mock(() => {}),
  error: mock(() => {}),
  debug: mock(() => {}),
};

mock.module('../../../config', () => ({
  prisma: {},
  ensureDatabaseConnection: mock(async () => {}),
  logger: sharedLogger,
  createLogger: () => sharedLogger,
  getDbProvider: () => 'PostgreSQL',
  getInsensitiveMode: () => ({}),
  getProjectRoot: () => 'C:\\Projects\\rapitas',
}));

export const reconcileOrphanedBlockedSessionsMock = mock(async () => ({
  reconciledSessionIds: [] as number[],
}));
export const pruneStaleWorktreePointersMock = mock(async () => 0);

// stale-recovery-helpers records WorkflowTransition rows through the real
// recorder, which opens the real Prisma client and hangs the suite (5s timeout).
mock.module('../../workflow/transition-recorder', () => ({
  recordTransition: mock(async () => {}),
  RECOVERY_REQUEUE_CAUSES: new Set<string>(),
}));

mock.module('./stale-blocked-session-reconciliation', () => ({
  reconcileOrphanedBlockedSessions: reconcileOrphanedBlockedSessionsMock,
  pruneStaleWorktreePointers: pruneStaleWorktreePointersMock,
}));

const loaded = await import('./stale-execution-recovery');
export const { recoverStaleExecutions, getInterruptedExecutions } = loaded;

export type MockPrisma = {
  agentExecution: {
    findMany: ReturnType<typeof mock>;
    findFirst: ReturnType<typeof mock>;
    update: ReturnType<typeof mock>;
    count: ReturnType<typeof mock>;
  };
  agentSession: {
    findMany: ReturnType<typeof mock>;
    update: ReturnType<typeof mock>;
  };
  task: {
    findUnique: ReturnType<typeof mock>;
    update: ReturnType<typeof mock>;
    updateMany: ReturnType<typeof mock>;
  };
  notification: {
    create: ReturnType<typeof mock>;
  };
};

/** テスト用の stale execution レコード。 */
export function makeStaleExecution(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    sessionId: 100,
    output: 'x'.repeat(20),
    session: {
      config: {
        task: { id: 1000, title: 'テストタスク', status: 'in-progress' },
      },
    },
    ...overrides,
  };
}

/** 後継判定の読み取り（id > 対象）には later を、一覧の読み取りには stale を返す。 */
export function staleThenLater(stale: unknown[], later: unknown[]) {
  return mock(async (args?: { where?: { id?: { gt?: number } } }) =>
    args?.where?.id?.gt !== undefined ? later : stale,
  );
}

/** デフォルトで空配列・成功応答を返す最小 Prisma スタブを生成する。 */
export function makeMockPrisma(overrides: Partial<MockPrisma> = {}): MockPrisma {
  // NOTE: モデル単位で deep-merge する — 呼び出し側が一部メソッドだけ
  // 差し替えても、残り（findFirst 等）はデフォルト実装が生きる。
  const base: MockPrisma = {
    agentExecution: {
      findMany: mock(async () => []),
      findFirst: mock(async () => null),
      update: mock(async () => ({})),
      count: mock(async () => 0),
    },
    agentSession: {
      findMany: mock(async () => []),
      update: mock(async () => ({})),
    },
    task: {
      findUnique: mock(async () => null),
      update: mock(async () => ({})),
      updateMany: mock(async () => ({ count: 1 })),
    },
    notification: {
      create: mock(async () => ({})),
    },
  } as MockPrisma;
  return {
    agentExecution: { ...base.agentExecution, ...overrides.agentExecution },
    agentSession: { ...base.agentSession, ...overrides.agentSession },
    task: { ...base.task, ...overrides.task },
    notification: { ...base.notification, ...overrides.notification },
  } as MockPrisma;
}

/** テスト用の最小 OrchestratorContext を生成する。 */
export function makeCtx(
  prisma: MockPrisma,
  overrides: Partial<OrchestratorContext> = {},
): OrchestratorContext {
  return {
    prisma: prisma as unknown as OrchestratorContext['prisma'],
    activeExecutions: new Map(),
    activeAgents: new Map(),
    isShuttingDown: false,
    serverStartedAt: new Date('2026-01-01T00:00:00Z'),
    emitEvent: mock(() => {}),
    startQuestionTimeout: mock(() => {}),
    cancelQuestionTimeout: mock(() => {}),
    getQuestionTimeoutInfo: mock(() => null),
    tryAcquireContinuationLock: mock(() => true),
    releaseContinuationLock: mock(() => {}),
    buildAgentConfigFromDb: mock(async () => ({ type: 'claude-code' as const, name: 'test' })),
    ...overrides,
  } as OrchestratorContext;
}

/** 共有の代役を既定の振る舞いに戻す。 */
export function resetRecoveryMocks(): void {
  reconcileOrphanedBlockedSessionsMock.mockClear();
  reconcileOrphanedBlockedSessionsMock.mockImplementation(async () => ({
    reconciledSessionIds: [],
  }));
  pruneStaleWorktreePointersMock.mockClear();
  pruneStaleWorktreePointersMock.mockImplementation(async () => 0);
  sharedLogger.error.mockClear();
  sharedLogger.info.mockClear();
}
