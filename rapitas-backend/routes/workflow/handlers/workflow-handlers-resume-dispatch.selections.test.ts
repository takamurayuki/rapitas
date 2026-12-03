/**
 * workflow-handlers-resume-dispatch.selections.test
 *
 * Task 1603: the answer dispatcher keeps the chosen options on the resume
 * path's transition (`question_resolved`), so answer records need not guess
 * the choice back from the answer body. Who answered on the reset-to-draft
 * path is recorded by applyIntakeQuestionAnswerLocked itself (see
 * workflow-handlers-resume-intake.test.ts).
 */
import { describe, expect, test, mock, beforeEach } from 'bun:test';

const FENCE = '```';
const plain = `# 確認\n\n${FENCE}json:options\n${JSON.stringify({
  questions: [{ id: 'Q1', summary: 's', options: [{ key: 'A', label: 'a' }], recommended: 'A' }],
})}\n${FENCE}`;
const at = new Date('2026-01-01T00:00:00Z');

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const mockFindFirstTransition = mock(() => Promise.resolve<Record<string, unknown> | null>(null));
mock.module('../../../config', () => ({
  prisma: {
    workflowTransition: { findFirst: mockFindFirstTransition, create: async () => undefined },
    workflowFile: {
      findFirst: async () => ({ id: 1, sha256: 'v1', updatedAt: at, content: plain }),
    },
    task: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async () => ({ updatedAt: at, workflowStatus: 'awaiting_question' }),
      update: async () => ({}),
    },
  },
  createLogger: () => noopLogger,
}));
mock.module('../../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: async () => plain,
  writeWorkflowFile: async () => '',
  WorkflowFileVersionConflictError: class extends Error {},
}));
mock.module('../../../services/workflow/publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => false,
}));

const mockIntake = mock((_p: { extraMetadata?: Record<string, unknown> }) =>
  Promise.resolve({ taskId: 1, ok: true as const, toStatus: 'draft' as const }),
);
mock.module('./workflow-handlers-resume', () => ({ applyIntakeQuestionAnswerLocked: mockIntake }));
const mockResume = mock((_p: { extraMetadata?: Record<string, unknown> }) =>
  Promise.resolve({
    taskId: 1,
    fromStatus: 'awaiting_question' as const,
    toStatus: 'in_progress' as const,
    source: 'transition_metadata' as const,
  }),
);
mock.module('./workflow-handlers-resume-continuation', () => ({
  applyResumeFromQuestionAnswerLocked: mockResume,
}));

const { applyQuestionAnswerByKind } = await import('./workflow-handlers-resume-dispatch');

const PROXY = 'オペレーター代理回答';
const resumePause = {
  id: 9,
  cause: 'file_saved:question',
  fromStatus: 'in_progress',
  metadata: { previousStatus: 'in_progress', kind: 'execution_continuation' },
};

beforeEach(() => {
  mockIntake.mockClear();
  mockResume.mockClear();
});

const resumeMeta = () => mockResume.mock.calls[0]![0].extraMetadata ?? {};

describe('the resume path keeps the chosen options on question_resolved', () => {
  test('selections given: they are kept on the transition metadata', async () => {
    mockFindFirstTransition.mockResolvedValue(resumePause);
    const selections = [{ questionId: 'Q1', selectedKey: 'A' }];
    await applyQuestionAnswerByKind({
      taskId: 1,
      answer: 'A',
      actor: 'user',
      sourceLabel: PROXY,
      selections,
    });
    expect(mockResume).toHaveBeenCalledTimes(1);
    expect(resumeMeta().selections).toEqual(selections);
    expect(resumeMeta().sourceLabel).toBe(PROXY);
  });

  test('no selections (free text): the key is absent, not an empty array', async () => {
    mockFindFirstTransition.mockResolvedValue(resumePause);
    await applyQuestionAnswerByKind({ taskId: 1, answer: 'そのまま', actor: 'user' });
    expect('selections' in resumeMeta()).toBe(false);
  });

  test('empty selections array: the key is absent', async () => {
    mockFindFirstTransition.mockResolvedValue(resumePause);
    await applyQuestionAnswerByKind({ taskId: 1, answer: 'x', actor: 'user', selections: [] });
    expect('selections' in resumeMeta()).toBe(false);
  });
});
