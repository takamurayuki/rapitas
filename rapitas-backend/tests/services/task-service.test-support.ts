/**
 * task-service test support
 *
 * The module mocks and the fake Prisma client shared by the task-service test files.
 * Importing it registers the mocks before task-service is loaded.
 */
import { mock } from 'bun:test';

// Prisma mock
// Supports both the interactive (callback) and the batch (array) form of $transaction.
function transactionImpl(arg: unknown): Promise<unknown> {
  return Array.isArray(arg)
    ? Promise.all(arg)
    : (arg as (tx: unknown) => Promise<unknown>)(mockPrisma);
}

export const mockPrisma = {
  task: {
    findMany: mock(() => Promise.resolve([])),
    findUnique: mock(() => Promise.resolve(null)),
    findFirst: mock(() => Promise.resolve(null)),
    create: mock(() => Promise.resolve({ id: 1 })),
    update: mock(() => Promise.resolve({})),
    delete: mock(() => Promise.resolve({})),
    deleteMany: mock(() => Promise.resolve({ count: 0 })),
    count: mock(() => Promise.resolve(0)),
  },
  taskLabel: {
    createMany: mock(() => Promise.resolve({ count: 0 })),
    deleteMany: mock(() => Promise.resolve({ count: 0 })),
  },
  // Label replacement runs through replaceTaskLabels now (#1330 review): ids
  // are verified, then the delete and create happen in one transaction. This
  // resolves every id and runs the callback against this same mock, so the
  // existing write assertions still hold.
  label: {
    findMany: mock((args: { where: { id: { in: number[] } } }) =>
      Promise.resolve(args.where.id.in.map((id) => ({ id }))),
    ),
  },
  // createTask fires a best-effort notification.create; the mock must expose it
  // or `prisma.notification.create` throws synchronously (the .catch can't catch
  // a property access on undefined) and task creation fails.
  notification: {
    create: mock(() => Promise.resolve({ id: 1 })),
  },
  // updateTask releases the theme's currentTaskId in the same transaction (task 1009).
  themeAutoRun: {
    updateMany: mock(() => Promise.resolve({ count: 0 })),
  },
  $transaction: mock(transactionImpl),
};

/** Ids duplicate cleanup handed to the deletion choke point. */
export const chokePointDeletes: number[] = [];

// Duplicate cleanup goes through the guarded deletion path now (#1330
// review), and that path uses its OWN prisma rather than the injected client —
// so it is stubbed here to keep these tests about the dedup logic. Both
// exports are mirrored; mock.module replaces the whole module.
mock.module('../../services/task/task-deletion', () => ({
  deleteTaskWithTrash: async (taskId: number) => {
    chokePointDeletes.push(taskId);
    return { taskId, outcome: 'deleted', trashId: 1 };
  },
  deleteTasksWithTrash: async (taskIds: number[]) => {
    const unique = [...new Set(taskIds)];
    chokePointDeletes.push(...unique);
    return { deleted: unique, protected: [], notFound: [], trashIds: unique.map(() => 1) };
  },
}));

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: mockPrisma,
}));
mock.module('../../services/communication/notification-service', () => ({
  notifyTaskCompleted: mock(() => Promise.resolve()),
  // Full mirror: task-mutations.ts now also imports createNotification —
  // an incomplete mock.module makes the IMPORT itself throw (bun rule).
  createNotification: mock(() => Promise.resolve({ id: 1 })),
}));
mock.module('../../src/services/user-behavior-service', () => ({
  UserBehaviorService: {
    recordTaskCreated: mock(() => Promise.resolve()),
    recordTaskStarted: mock(() => Promise.resolve()),
    recordTaskCompleted: mock(() => Promise.resolve()),
    recordBehavior: mock(() => Promise.resolve()),
  },
}));
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: mock(() => Promise.resolve({ content: '{}', tokensUsed: 0 })),
  getDefaultProvider: mock(() => Promise.resolve('openai')),
  isAnyApiKeyConfigured: mock(() => Promise.resolve(false)),
}));
const noopLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noopLog,
  // task-mutations imports `{ logger }` directly; omitting it makes the whole
  // module fail to link ("export 'logger' not found").
  logger: noopLog,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

export const taskService = await import('../../services/task/task-service');

export const { UserBehaviorService } = await import('../../src/services/user-behavior-service');

/** Reset every model mock and restore the resolving defaults. */
export function resetAllMocks() {
  for (const model of Object.values(mockPrisma)) {
    if (typeof model === 'object' && model !== null) {
      for (const method of Object.values(model)) {
        if (typeof method === 'function' && 'mockReset' in method) {
          (method as ReturnType<typeof mock>).mockReset();
        }
      }
    }
  }
  // $transaction is not a model, so the loop above skips it; its calls would leak across tests.
  mockPrisma.$transaction.mockReset();
  mockPrisma.$transaction.mockImplementation(transactionImpl);
  // Restore a resolving default after reset — createTask chains
  // `notification.create(...).catch(...)`, so a reset (undefined-returning) mock
  // would throw on `.catch` of undefined.
  mockPrisma.notification.create.mockResolvedValue({ id: 1 });
  // Same reason: replaceTaskLabels verifies the ids before writing, and a
  // reset mock would hand it undefined instead of a list.
  mockPrisma.label.findMany.mockImplementation((args: { where: { id: { in: number[] } } }) =>
    Promise.resolve(args.where.id.in.map((id) => ({ id }))),
  );
}
