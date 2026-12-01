/**
 * workflow-handlers-resume.test-helpers
 *
 * Module mocks shared by the answer-question handler test files. Import it
 * before loading the module under test. Test support only.
 */
import { mock } from 'bun:test';

export const mockFindUnique = mock(() => Promise.resolve<Record<string, unknown> | null>(null));
export const mockUpdate = mock(() => Promise.resolve({}));
export const mockUpdateMany = mock(() => Promise.resolve({ count: 0 }));
export const mockFindFirstTransition = mock(() =>
  Promise.resolve<Record<string, unknown> | null>(null),
);
export const mockRecordTransition = mock((_row?: unknown) => Promise.resolve());
export const mockPrisma = {
  task: {
    findUnique: mockFindUnique,
    update: mockUpdate,
    updateMany: mockUpdateMany,
  },
  workflowTransition: {
    findFirst: mockFindFirstTransition,
    create: mock(() => Promise.resolve({})),
  },
  // NOTE: The answer's own transition is written inside a transaction; it reaches
  // the same spy as recordTransition so assertions do not depend on the path.
  $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> =>
    fn({ ...mockPrisma, workflowTransition: { create: createInTransaction } }),
};
async function createInTransaction(args: {
  data: { cause: string; metadata: string };
}): Promise<unknown> {
  const { data } = args;
  if (data.cause !== 'question_resolved') {
    return (mockPrisma.workflowTransition.create as (a: unknown) => Promise<unknown>)(args);
  }
  return mockRecordTransition({ ...data, metadata: JSON.parse(data.metadata) });
}
mock.module('../../../config', () => ({
  prisma: mockPrisma,
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));
mock.module('../../../config/database', () => ({ prisma: mockPrisma }));
mock.module('../../../services/workflow/transition-recorder', () => ({
  recordTransition: mockRecordTransition,
}));
export const mockArchiveWorkflowFile = mock(() => Promise.resolve());
export const mockReadWorkflowFile = mock(() => Promise.resolve<string | null>(null));
export const mockWriteWorkflowFile = mock(() => Promise.resolve(''));
mock.module('../../../services/workflow/workflow-file-utils', () => ({
  archiveWorkflowFile: mockArchiveWorkflowFile,
  readWorkflowFile: mockReadWorkflowFile,
  writeWorkflowFile: mockWriteWorkflowFile,
}));
export const mockResolveTaskWorkflowState = mock(() =>
  Promise.resolve<Record<string, unknown> | null>(null),
);
mock.module('../../../services/task/task-resolver', () => ({
  resolveTaskWorkflowState: mockResolveTaskWorkflowState,
}));
export const mockIsLatestExecutionCancelled = mock(() => Promise.resolve(false));
mock.module('../../../services/workflow/publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: mockIsLatestExecutionCancelled,
}));
export const mockTriggerReExecutionAfterAnswer = mock(() =>
  Promise.resolve<'started' | 'waiting_slot'>('started'),
);
export const mockTriggerRedispatchAfterResume = mock(() => Promise.resolve());
mock.module('./workflow-handlers-resume-redispatch', () => ({
  triggerReExecutionAfterAnswer: mockTriggerReExecutionAfterAnswer,
  triggerRedispatchAfterResume: mockTriggerRedispatchAfterResume,
}));
mock.module('../../../middleware/error-handler', () => ({
  ValidationError: class ValidationError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'ValidationError';
    }
  },
  NotFoundError: class NotFoundError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'NotFoundError';
    }
  },
  ConflictError: class ConflictError extends Error {
    code?: string;
    constructor(msg: string, code?: string) {
      super(msg);
      this.name = 'ConflictError';
      this.code = code;
    }
  },
}));

/** Restore every mock to its default answer. */
export function resetAnswerMocks(): void {
  mockFindUnique.mockReset();
  mockPrisma.workflowTransition.create.mockClear();
  mockUpdate.mockReset().mockResolvedValue({});
  mockUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  mockFindFirstTransition
    .mockReset()
    .mockResolvedValue({ id: 1, cause: 'intake_question', fromStatus: 'draft', metadata: {} });
  mockRecordTransition.mockReset().mockResolvedValue(undefined);
  mockArchiveWorkflowFile.mockReset().mockResolvedValue(undefined);
  mockReadWorkflowFile.mockReset().mockResolvedValue(null);
  mockWriteWorkflowFile.mockReset().mockResolvedValue('');
  mockResolveTaskWorkflowState.mockReset();
  mockTriggerReExecutionAfterAnswer.mockReset().mockResolvedValue('started');
  mockTriggerRedispatchAfterResume.mockReset().mockResolvedValue(undefined);
  mockIsLatestExecutionCancelled.mockReset().mockResolvedValue(false);
}
