/**
 * verify-self-repair fixture
 *
 * Module mocks and their per-test reset shared by the verify-self-repair test files.
 * Import it before the module under test: mock.module must run first.
 */
import { mock } from 'bun:test';

export const mockPrisma = {
  workflowTransition: {
    count: mock(() => Promise.resolve(0)),
    findFirst: mock(() => Promise.resolve(null as { cause: string; createdAt: Date } | null)),
    // NOTE: Added (task 619) — the non-convergence check reads prior repair
    // reasons. Default [] keeps every pre-existing case on the bounce path.
    findMany: mock(() => Promise.resolve([] as { metadata: string | null }[])),
  },
  workflowFile: { findFirst: mock(() => Promise.resolve(null)) },
  task: {
    // NOTE: updateMany に追随（96012d96 の CAS 化でサービス側が update → updateMany に
    // 変わった際、このモックが未更新で全ケース throw していた）。count:1 = CAS成立。
    updateMany: mock(() => Promise.resolve({ count: 1 })),
    findUnique: mock(() =>
      Promise.resolve({ themeId: null } as {
        themeId: number | null;
        title?: string;
        acceptanceCriteria?: string | null;
      }),
    ),
  },
  // NOTE: Added — verify-self-repair.ts:52 reads verifyRepairLimit from userSettings.
  userSettings: { findFirst: mock(() => Promise.resolve(null)) },
  // NOTE: Added — verify-self-repair.ts:65 reads the last task_retried entry from activityLog.
  activityLog: { findFirst: mock(() => Promise.resolve(null)) },
};
export const recordTransition = mock(() => Promise.resolve());
export const writeWorkflowFile = mock(() => Promise.resolve('/p/question.md'));
export const readWorkflowFile = mock(() => Promise.resolve('' as string | null));
const resolveWorkflowDir = mock(() => Promise.resolve({ dir: '/wf/1' }));

export const evaluatedAt = new Date('2026-09-08T00:00:00Z');
let repairState = { status: 'in-progress', workflowStatus: 'in_progress', updatedAt: evaluatedAt };
export const queuedItem = mock(async (): Promise<{ id: number } | null> => null);
const databaseMock = {
  ...mockPrisma,
  task: {
    ...mockPrisma.task,
    findFirst: async () => null,
    updateMany: async (args: { data: Partial<typeof repairState> }) => {
      const result = await (
        mockPrisma.task.updateMany as (...args: unknown[]) => Promise<{ count: number }>
      )(args);
      if (result.count === 1) repairState = { ...repairState, ...args.data };
      return result;
    },
    findUnique: async (...args: unknown[]) => {
      const row = await (
        mockPrisma.task.findUnique as (
          ...args: unknown[]
        ) => Promise<Record<string, unknown> | null>
      )(...args);
      return row ? { ...repairState, ...row } : null;
    },
  },
  agentExecution: { findFirst: async () => null },
  themeAutoRun: {
    findFirst: async () =>
      (await isThemeAutoRunActive()) ? { enabled: true, status: 'running' } : null,
  },
  workflowQueueItem: {
    findFirst: queuedItem,
    create: (args: { data: unknown }) =>
      (enqueue as (...args: unknown[]) => Promise<{ id: number }>)(args.data),
  },
  workflowFileVersion: { create: async () => undefined },
  workflowFile: {
    ...mockPrisma.workflowFile,
    findUnique: (args: { where: { taskId_fileType: { fileType: string } } }) =>
      args.where.taskId_fileType.fileType === 'plan'
        ? mockPrisma.workflowFile.findFirst()
        : Promise.resolve(null),
    upsert: (args: { create: { taskId: number; content: string } }) =>
      (writeWorkflowFile as (...args: unknown[]) => Promise<string>)(
        args.create.taskId,
        'verify',
        args.create.content,
      ),
  },
  workflowTransition: {
    ...mockPrisma.workflowTransition,
    findFirst: async (...args: unknown[]) => {
      const row = await (
        mockPrisma.workflowTransition.findFirst as (
          ...args: unknown[]
        ) => Promise<{ cause: string; createdAt: Date } | null>
      )(...args);
      const query = args[0] as { where?: { cause?: { in: string[] } } };
      return row && query.where?.cause && !query.where.cause.in.includes(row.cause) ? null : row;
    },
    create: async (args: { data: { metadata: string } }) =>
      (recordTransition as (...args: unknown[]) => Promise<void>)({
        ...args.data,
        metadata: JSON.parse(args.data.metadata),
      }),
  },
};
Object.assign(databaseMock, {
  $transaction: async (operation: (tx: typeof databaseMock) => unknown) => operation(databaseMock),
});

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/database', () => ({
  prisma: databaseMock,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('../../services/workflow/workflow-file-utils', () => ({
  resolveWorkflowDir,
  readWorkflowFile,
  writeWorkflowFile,
  cleanupRootWorkflowFiles: () => Promise.resolve(),
  extractMarkdownFromOutput: () => null,
}));
mock.module('../../services/workflow/transition-recorder', () => ({ recordTransition }));

// Self-drive (B fix): the bounce re-queues the task and idempotently starts the
// runner. Capture both to assert they fire on bounce but not on exhaustion.
export const enqueue = mock(() => Promise.resolve({ id: 1 }));
export const startProcessing = mock(() => {});
mock.module('../../services/workflow/workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => ({ enqueue }) },
}));
mock.module('../../services/workflow/workflow-runner', () => ({
  WorkflowRunner: { getInstance: () => ({ startProcessing }) },
}));
// Theme auto-run state: default INACTIVE so ensureRunnerResumes self-drives
// (single/manual exec) — the behavior the existing assertions expect. The
// concurrency-guard test flips this to active.
export const isThemeAutoRunActive = mock(() => Promise.resolve(false));
mock.module('../../services/workflow/auto-run/theme-auto-run-service', () => ({
  isThemeAutoRunActive,
}));

// task 619: 収束打ち切り時のエスカレーション呼び出しを spy 化（フルミラー必須 —
// bun mock.module はモジュール全体を置換するため実 export を全て提供する）。
export const escalateBlockedTask = mock(() => Promise.resolve(true));
mock.module('../../services/workflow/blocked-task-escalation', () => ({
  escalateBlockedTask,
  BLOCKED_ESCALATED_CAUSE: 'blocked_escalated',
  countEscalatedBlocked: () => Promise.resolve(0),
}));

/** Restore every shared mock to its default before a test. */
export function resetRepairMocks(): void {
  repairState = { status: 'in-progress', workflowStatus: 'in_progress', updatedAt: evaluatedAt };
  queuedItem.mockReset().mockResolvedValue(null);
  delete process.env.RAPITAS_MAX_VERIFY_REPAIRS;
  delete process.env.RAPITAS_VERIFY_NONCONVERGENCE_THRESHOLD;
  mockPrisma.workflowTransition.count.mockReset();
  mockPrisma.workflowFile.findFirst.mockReset();
  mockPrisma.task.updateMany.mockReset();
  recordTransition.mockReset();
  writeWorkflowFile.mockReset();
  readWorkflowFile.mockReset();
  mockPrisma.workflowTransition.count.mockResolvedValue(0);
  mockPrisma.workflowFile.findFirst.mockResolvedValue(null);
  mockPrisma.task.updateMany.mockResolvedValue({ count: 1 });
  recordTransition.mockResolvedValue(undefined);
  writeWorkflowFile.mockResolvedValue('/p/question.md');
  readWorkflowFile.mockResolvedValue('');
  enqueue.mockReset();
  startProcessing.mockReset();
  enqueue.mockResolvedValue({ id: 1 });
  mockPrisma.task.findUnique.mockReset();
  mockPrisma.task.findUnique.mockResolvedValue({ themeId: null });
  isThemeAutoRunActive.mockReset();
  isThemeAutoRunActive.mockResolvedValue(false);
  // NOTE: Must reset per-test — a test that sets verifyRepairLimit would
  // otherwise leak into later tests since these mocks are shared across it()s.
  mockPrisma.userSettings.findFirst.mockReset();
  mockPrisma.userSettings.findFirst.mockResolvedValue(null);
  mockPrisma.activityLog.findFirst.mockReset();
  mockPrisma.activityLog.findFirst.mockResolvedValue(null);
  // NOTE: task 619 — non-convergence inputs must reset per test.
  mockPrisma.workflowTransition.findMany.mockReset();
  mockPrisma.workflowTransition.findMany.mockResolvedValue([]);
  // NOTE (task 832 premortem #1): workflowTransition.findFirst is shared with
  // the `hasFreshVerifyRejection` describe below. Without a reset here, an
  // implementation it sets earlier in a full-suite run leaks into this
  // describe's window-boundary query and only fails when run alongside it.
  mockPrisma.workflowTransition.findFirst.mockReset();
  mockPrisma.workflowTransition.findFirst.mockResolvedValue(null);
  escalateBlockedTask.mockReset();
  escalateBlockedTask.mockResolvedValue(true);
}

export const { attemptVerifyRepair, hasFreshVerifyRejection } =
  await import('../../services/workflow/verify-self-repair');
