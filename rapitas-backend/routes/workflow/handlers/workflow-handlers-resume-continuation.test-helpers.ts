/**
 * workflow-handlers-resume-continuation.test-helpers
 *
 * Module mocks shared by the resume-continuation test files. Import it before
 * loading the module under test. Test support only.
 */
import { mock } from 'bun:test';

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

export const mockApplyQuestionAnswerByKind = mock(() =>
  Promise.resolve({
    taskId: 1,
    ok: true as const,
    toStatus: 'in_progress' as const,
    kind: 'execution_continuation' as const,
  }),
);
mock.module('./workflow-handlers-resume-dispatch', () => ({
  applyQuestionAnswerByKind: mockApplyQuestionAnswerByKind,
}));

export const mockFindFirstTransition = mock(() =>
  Promise.resolve<Record<string, unknown> | null>(null),
);
export const mockUpdate = mock(() => Promise.resolve({}));
export const mockUpdateMany = mock(() => Promise.resolve({ count: 1 }));
export const mockRecordTransition = mock((_row?: unknown) => Promise.resolve());
// Rows written inside a transaction reach the same spy as recordTransition, and
// only when the whole transaction succeeds — as a rollback would behave.
async function $transaction(fn: (tx: unknown) => Promise<unknown>): Promise<void> {
  const staged: { metadata: string }[] = [];
  await fn({
    task: { update: mockUpdate },
    workflowTransition: {
      create: async ({ data }: { data: { metadata: string } }) => staged.push(data),
    },
  });
  for (const row of staged) {
    await mockRecordTransition({ ...row, metadata: JSON.parse(row.metadata) });
  }
}
mock.module('../../../config', () => ({
  prisma: {
    task: { update: mockUpdate, updateMany: mockUpdateMany },
    workflowTransition: { findFirst: mockFindFirstTransition },
    $transaction,
  },
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

mock.module('../../../services/workflow/transition-recorder', () => ({
  recordTransition: mockRecordTransition,
}));

export const mockReadWorkflowFile = mock(() => Promise.resolve<string | null>(null));
export const mockWriteWorkflowFile = mock((_taskId: number, _fileType: string, _content: string) =>
  Promise.resolve(''),
);
mock.module('../../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: mockReadWorkflowFile,
  writeWorkflowFile: mockWriteWorkflowFile,
}));

export const mockResolveTaskWorkflowState = mock(() =>
  Promise.resolve<Record<string, unknown> | null>(null),
);
mock.module('../../../services/task/task-resolver', () => ({
  resolveTaskWorkflowState: mockResolveTaskWorkflowState,
}));

export const mockTriggerRedispatchAfterResume = mock(() => Promise.resolve());
mock.module('./workflow-handlers-resume-redispatch', () => ({
  triggerRedispatchAfterResume: mockTriggerRedispatchAfterResume,
}));

/** Restore every mock to its default answer. */
export function resetContinuationMocks(): void {
  mockFindFirstTransition.mockReset();
  mockUpdate.mockReset().mockResolvedValue({});
  mockUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  mockRecordTransition.mockReset().mockResolvedValue(undefined);
  mockReadWorkflowFile.mockReset().mockResolvedValue(null);
  mockWriteWorkflowFile.mockReset().mockResolvedValue('');
  mockResolveTaskWorkflowState.mockReset().mockResolvedValue({
    id: 1,
    workflowStatus: 'awaiting_question',
  });
  mockTriggerRedispatchAfterResume.mockReset().mockResolvedValue(undefined);
  mockApplyQuestionAnswerByKind.mockReset().mockResolvedValue({
    taskId: 1,
    ok: true,
    toStatus: 'in_progress',
    kind: 'execution_continuation',
  });
}
