/**
 * workflow-reconciler-blocked-mocks
 *
 * Module mocks, spies and fixtures shared by the split workflow-reconciler-blocked tests.
 * Holds no test cases; each test file registers the mocks itself before importing its target.
 */
import { mock } from 'bun:test';
import { installResumeFixtures } from './blocked-retry-fixtures';

export const mockPrisma = {
  task: {
    findMany: mock(() => Promise.resolve([] as unknown[])),
    update: mock(() => Promise.resolve({})),
    updateMany: mock(() => Promise.resolve({ count: 1 })),
    // The shared completion check reads the review hold; without this the read
    // throws and the check now refuses ("could not confirm" ≠ "not held").
    findUnique: mock(() => Promise.resolve({ haltReason: null, workflowStatus: 'blocked' })),
  },
  agentExecution: { findFirst: mock(() => Promise.resolve(null as unknown)) },
  workflowTransition: {
    count: mock(() => Promise.resolve(0)),
    findFirst: mock(() => Promise.resolve(null as unknown)),
    findMany: mock(() => Promise.resolve([] as unknown[])),
  },
  themeAutoRun: { findMany: mock(() => Promise.resolve([{ themeId: 1 }] as unknown[])) },
  userSettings: { findFirst: mock(() => Promise.resolve(null as unknown)) },
  activityLog: { findFirst: mock(() => Promise.resolve(null as unknown)) },
};
export const recordTransition = mock(() => Promise.resolve());
export const automationPolicy = mock(async () => ({ autoMergePR: false }));
export const resolveBlockedTaskEvidence = mock(() =>
  Promise.resolve({ isSuccess: false, source: 'none' as const }),
);
export const escalateBlockedTask = mock(() => Promise.resolve(true));
export const reescalateIfOverdue = mock(() => Promise.resolve(false));
// Return type widened to BlockedPrRecoveryOutcome (task 895, 2nd repair round):
// a plain boolean cannot distinguish "genuinely failed" (safe for the caller's
// blind full reset) from "declined because stopped" / "lost a CAS race" (must
// NOT fall through to that reset). Default 'failed' keeps the pre-existing
// happy-path tests exercising the unchanged full-reset fallback.
export const attemptPrOnlyRecovery = mock(() => Promise.resolve('failed' as const));

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

/**
 * Register every module mock the blocked-reconciler tests need.
 * Call it before dynamically importing the module under test.
 */
export function installBlockedReconcilerMocks(): void {
  // NOTE: Mirror ALL real exports of automation-policy — bun mock.module is
  // process-global, and verify-settle-artifact-recovery.ts (pulled in
  // transitively via workflow-reconciler-requeue's isAwaitingRequiredMerge)
  // imports resolveLandingMode/isStagedCompletionEnabled from this same module.
  mock.module('../../services/workflow/automation-policy', () => ({
    resolveAutomationPolicy: automationPolicy,
    resolveLandingMode: (p: {
      autoMergePR?: boolean;
      autoCreatePR?: boolean;
      autoCommit?: boolean;
    }) => {
      if (p.autoMergePR) return 'merge';
      if (p.autoCreatePR) return 'pr';
      if (p.autoCommit) return 'commit';
      return 'none';
    },
    isStagedCompletionEnabled: () =>
      process.env.RAPITAS_STAGED_COMPLETION !== 'false' &&
      process.env.RAPITAS_STAGED_COMPLETION !== '0',
  }));
  mock.module('../../config/database', () => ({
    prisma: mockPrisma,
    ensureDatabaseConnection: () => Promise.resolve(),
  }));
  mock.module('../../config/logger', () => ({
    createLogger: () => noopLogger,
    logger: noopLogger,
    getBackendLogFilePath: () => '/tmp/backend.log',
  }));
  mock.module('../../services/workflow/transition-recorder', () => ({ recordTransition }));
  mock.module('../../services/workflow/blocked-task-evidence', () => ({
    resolveBlockedTaskEvidence,
  }));
  mock.module('../../services/workflow/blocked-task-escalation', () => ({
    escalateBlockedTask,
    reescalateIfOverdue,
    countEscalatedBlocked: mock(() => Promise.resolve(0)),
    BLOCKED_ESCALATED_CAUSE: 'blocked_escalated',
    BLOCKED_REESCALATED_CAUSE: 'blocked_reescalated',
  }));
  mock.module('../../services/workflow/blocked-pr-retry-recovery', () => ({
    attemptPrOnlyRecovery,
    canReviveBlockedPrRetry: async () => true,
  }));
}

export const NOW = 1_800_000_000_000;
export const OLD = new Date(NOW - 60 * 60 * 1000); // 1h 前（settle 済み・2日以内）

/**
 * Build a blocked task row.
 *
 * @param overrides - Fields replacing the defaults. / 上書きする項目
 * @returns A task row as the mocked query returns it. / モックが返すタスク行
 */
export function blockedTask(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 595,
    title: 'blocked タスク',
    themeId: 1,
    workflowStatus: 'draft',
    completedAt: null,
    updatedAt: OLD,
    ...overrides,
  };
}

/** Restore every spy to its default answer. Call it from beforeEach. */
export function resetBlockedReconcilerMocks(): void {
  mockPrisma.task.updateMany.mockReset().mockResolvedValue({ count: 1 });
  automationPolicy.mockReset().mockResolvedValue({ autoMergePR: false });
  mockPrisma.task.findMany.mockReset().mockResolvedValue([]);
  mockPrisma.task.update.mockReset().mockResolvedValue({});
  mockPrisma.agentExecution.findFirst.mockReset().mockResolvedValue(null);
  mockPrisma.workflowTransition.count.mockReset().mockResolvedValue(0);
  mockPrisma.workflowTransition.findMany.mockReset().mockResolvedValue([]);
  installResumeFixtures(mockPrisma);
  mockPrisma.themeAutoRun.findMany.mockReset().mockResolvedValue([{ themeId: 1 }]);
  mockPrisma.userSettings.findFirst.mockReset().mockResolvedValue(null);
  mockPrisma.activityLog.findFirst.mockReset().mockResolvedValue(null);
  recordTransition.mockReset().mockResolvedValue(undefined);
  resolveBlockedTaskEvidence.mockReset().mockResolvedValue({ isSuccess: false, source: 'none' });
  escalateBlockedTask.mockReset().mockResolvedValue(true);
  reescalateIfOverdue.mockReset().mockResolvedValue(false);
  attemptPrOnlyRecovery.mockReset().mockResolvedValue('failed');
}

/**
 * Missing-PR history rows for the repeat judgement, oldest first.
 *
 * @param causes - Row causes; every failure row carries the same hook output. / 行の cause
 * @param metadata - Metadata of the failure rows. / 失敗の行の metadata
 * @returns Rows as `workflowTransition.findMany` returns them. / 行の一覧
 */
export function prFailureRows(
  causes: string[],
  metadata: Record<string, unknown> = {
    prError: 'Command failed: git push',
    pushOutput: '[stdout]\n❌ Frontend typecheck failed',
  },
) {
  return causes.map((cause) => ({ cause, metadata: JSON.stringify(metadata) }));
}
