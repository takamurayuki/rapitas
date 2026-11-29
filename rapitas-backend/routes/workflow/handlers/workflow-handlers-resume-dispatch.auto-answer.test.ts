/**
 * workflow-handlers-resume-dispatch.auto-answer.test
 *
 * Task 1537: the no-reply auto-answer through the REAL answer dispatcher and
 * the real in-lock guard. Between the reconciler's snapshot and the lock a
 * person can replace the question, answer it, or a new pause can begin; each
 * must leave the old round unanswered and its 自動採用 note unwritten. The
 * unchanged case answers once and appends the note once, after the slot.
 */
import { describe, expect, test, mock, beforeEach } from 'bun:test';

const FENCE = '```';
const plain = `# 確認\n\n${FENCE}json:options\n${JSON.stringify({
  questions: [{ id: 'Q1', summary: 's', options: [{ key: 'A', label: 'a' }], recommended: 'A' }],
})}\n${FENCE}`;
const at = new Date('2026-01-01T00:00:00Z');
/** The question.md row the in-lock guard re-reads. */
let questionFile: { id: number; sha256: string; updatedAt: Date; content: string } | null = null;

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const mockFindFirstTransition = mock(() => Promise.resolve<Record<string, unknown> | null>(null));
const mockUpdateMany = mock(() => Promise.resolve({ count: 1 }));
const mockTaskFindUnique = mock(() =>
  Promise.resolve<{ updatedAt: Date; workflowStatus: string | null } | null>({
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    workflowStatus: 'awaiting_question',
  }),
);
const mockTaskUpdate = mock(() => Promise.resolve({}));
const mockCreateTransition = mock(() => Promise.resolve(undefined));
mock.module('../../../config', () => ({
  prisma: {
    workflowTransition: { findFirst: mockFindFirstTransition, create: mockCreateTransition },
    workflowFile: { findFirst: async () => (questionFile ? { ...questionFile } : null) },
    task: { updateMany: mockUpdateMany, findUnique: mockTaskFindUnique, update: mockTaskUpdate },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        task: { update: mockTaskUpdate },
        workflowTransition: { create: mockCreateTransition },
      }),
  },
  createLogger: () => noopLogger,
}));

const mockReadWorkflowFile = mock(() => Promise.resolve<string | null>(null));
const mockWriteWorkflowFile = mock(async (..._a: unknown[]) => '');
mock.module('../../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: mockReadWorkflowFile,
  writeWorkflowFile: mockWriteWorkflowFile,
  WorkflowFileVersionConflictError: class extends Error {},
}));

mock.module('../../../middleware/error-handler', () => ({
  NotFoundError: class NotFoundError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'NotFoundError';
    }
  },
  ValidationError: class ValidationError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'ValidationError';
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

const mockIsLatestExecutionCancelled = mock(() => Promise.resolve(false));
mock.module('../../../services/workflow/publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: mockIsLatestExecutionCancelled,
}));

const mockApplyIntakeQuestionAnswerLocked = mock(() =>
  Promise.resolve({ taskId: 1, ok: true as const, toStatus: 'draft' as const }),
);
const mockApplyCriteriaReviewSelection = mock(() => Promise.resolve(true));
mock.module('../../../services/workflow/research-criteria-review', () => ({
  applyCriteriaReviewSelection: mockApplyCriteriaReviewSelection,
}));
mock.module('./workflow-handlers-resume', () => ({
  applyIntakeQuestionAnswerLocked: mockApplyIntakeQuestionAnswerLocked,
}));

const mockApplyResumeFromQuestionAnswerLocked = mock(() =>
  Promise.resolve({
    taskId: 1,
    fromStatus: 'awaiting_question' as const,
    toStatus: 'in_progress' as const,
    source: 'transition_metadata' as const,
  }),
);
mock.module('./workflow-handlers-resume-continuation', () => ({
  applyResumeFromQuestionAnswerLocked: mockApplyResumeFromQuestionAnswerLocked,
}));

const { applyQuestionAnswerByKind } = await import('./workflow-handlers-resume-dispatch');

const PAUSE = {
  id: 9,
  cause: 'file_saved:question',
  fromStatus: 'in_progress',
  metadata: { previousStatus: 'in_progress' },
};
const snapshot = () => ({
  pauseTransitionId: 9,
  file: { id: 1, sha256: 'v1', updatedAt: at, content: plain },
  taskUpdatedAt: at,
  noteBlock: '\n\n## 自動採用（無応答タイムアウト）',
});
const autoParams = () => ({
  taskId: 1,
  answer: 'A',
  actor: 'system' as const,
  sourceLabel: '推奨案の自動採用（無応答タイムアウト）',
  autoAnswer: snapshot(),
});

beforeEach(() => {
  questionFile = { id: 1, sha256: 'v1', updatedAt: at, content: plain };
  mockFindFirstTransition.mockReset().mockResolvedValue(PAUSE);
  mockUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  mockTaskFindUnique
    .mockReset()
    .mockResolvedValue({ updatedAt: at, workflowStatus: 'awaiting_question' });
  mockIsLatestExecutionCancelled.mockReset().mockResolvedValue(false);
  mockWriteWorkflowFile.mockReset().mockResolvedValue('');
  mockApplyResumeFromQuestionAnswerLocked.mockClear();
  mockApplyIntakeQuestionAnswerLocked.mockClear();
});

const nothingHappened = () => {
  expect(mockApplyResumeFromQuestionAnswerLocked).not.toHaveBeenCalled();
  expect(mockApplyIntakeQuestionAnswerLocked).not.toHaveBeenCalled();
  expect(mockWriteWorkflowFile).not.toHaveBeenCalled();
};

describe('the auto-answer through the dispatcher', () => {
  test('unchanged: answered once, the slot is claimed on the snapshot time, the note written once', async () => {
    await applyQuestionAnswerByKind(autoParams());
    expect(mockApplyResumeFromQuestionAnswerLocked).toHaveBeenCalledTimes(1);
    const slot = mockUpdateMany.mock.calls.at(-1)![0] as unknown as { where: { updatedAt?: Date } };
    expect(slot.where.updatedAt?.getTime()).toBe(at.getTime());
    expect(mockWriteWorkflowFile).toHaveBeenCalledTimes(1);
    const [, , content, expected] = mockWriteWorkflowFile.mock.calls[0]!;
    expect(String(content)).toContain('## 自動採用');
    expect(expected).toEqual({ id: 1, sha256: 'v1', updatedAt: at });
  });

  test('a person replaced the question after the snapshot: stale, nothing answered or written', async () => {
    questionFile = {
      id: 1,
      sha256: 'v2',
      updatedAt: new Date('2026-01-01T00:05:00Z'),
      content: plain,
    };
    await expect(applyQuestionAnswerByKind(autoParams())).rejects.toMatchObject({
      code: 'auto_answer_stale',
    });
    nothingHappened();
  });

  test('a new pause began after the snapshot: outdated, nothing answered or written', async () => {
    mockFindFirstTransition.mockResolvedValue({ ...PAUSE, id: 10 });
    await expect(applyQuestionAnswerByKind(autoParams())).rejects.toBeDefined();
    nothingHappened();
  });

  test('a person answered first (task row moved): the slot is lost, nothing answered or written', async () => {
    mockUpdateMany.mockResolvedValue({ count: 0 });
    await expect(applyQuestionAnswerByKind(autoParams())).rejects.toMatchObject({
      code: 'question_already_answered',
    });
    nothingHappened();
  });

  test('the question became one for a person: refused, nothing answered or written', async () => {
    const gated = plain.replace('"label":"a"', '"label":"a","mutatesGate":true');
    questionFile = { id: 1, sha256: 'v1', updatedAt: at, content: gated };
    await expect(applyQuestionAnswerByKind(autoParams())).rejects.toMatchObject({
      code: 'auto_answer_needs_human',
    });
    nothingHappened();
  });
});
