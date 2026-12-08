/**
 * workflow-handlers-resume-question-version.test
 *
 * F3 of the task 1654 bounce: an unattended answer passes the question version
 * it read (`expectedQuestion`), and applyQuestionAnswerByKind refuses it with
 * 409 `question_outdated` — inside the task lock, before any route (the
 * file-split one included) — when the pause or the question.md body changed.
 * An answer without `expectedQuestion` (a human's) is unaffected.
 */
import { describe, expect, test, mock, beforeEach } from 'bun:test';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const mockFindFirstTransition = mock(() => Promise.resolve<Record<string, unknown> | null>(null));
const mockUpdateMany = mock(() => Promise.resolve({ count: 1 }));
mock.module('../../../config', () => ({
  prisma: {
    workflowTransition: { findFirst: mockFindFirstTransition, create: mock(async () => ({})) },
    task: {
      updateMany: mockUpdateMany,
      findUnique: async () => ({ workflowStatus: 'awaiting_question' }),
      update: async () => ({}),
    },
  },
  createLogger: () => noopLogger,
}));

const mockReadWorkflowFile = mock((..._args: unknown[]) => Promise.resolve<string | null>(null));
mock.module('../../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: mockReadWorkflowFile,
  writeWorkflowFile: async () => '',
}));
mock.module('../../../services/workflow/publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => false,
}));
const mockApplyResume = mock(async () => ({
  taskId: 1,
  fromStatus: 'awaiting_question' as const,
  toStatus: 'plan_created' as const,
  source: 'transition_metadata' as const,
}));
mock.module('./workflow-handlers-resume-continuation', () => ({
  applyResumeFromQuestionAnswerLocked: mockApplyResume,
}));
mock.module('./workflow-handlers-resume', () => ({
  applyIntakeQuestionAnswerLocked: async () => ({ taskId: 1, ok: true, toStatus: 'draft' }),
}));
const mockFileSplit = mock(async () => ({ taskId: 1, ok: true, toStatus: 'draft', kind: 'x' }));
mock.module('./resume/file-split-route', () => ({ answerFileSplitQuestion: mockFileSplit }));

const { applyQuestionAnswerByKind } = await import('./workflow-handlers-resume-dispatch');
const { assertQuestionVersion } = await import('./workflow-handlers-resume-guards');

const BODY = '# 質問\n本文';
const pause = (id: number, cause = 'file_saved:question') => ({
  id,
  cause,
  fromStatus: 'plan_created',
  metadata: JSON.stringify({ previousStatus: 'plan_created' }),
});

beforeEach(() => {
  mockFindFirstTransition.mockReset();
  mockReadWorkflowFile.mockReset().mockResolvedValue(BODY);
  mockUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  mockApplyResume.mockClear();
  mockFileSplit.mockClear();
});

const answer = (expectedQuestion?: { pauseTransitionId: number; content: string }) =>
  applyQuestionAnswerByKind({
    taskId: 1,
    answer: '回答',
    actor: 'system',
    ...(expectedQuestion ? { expectedQuestion } : {}),
  });

describe('assertQuestionVersion', () => {
  test('passes when the pause id and the body match', async () => {
    await expect(
      assertQuestionVersion(1, 7, { pauseTransitionId: 7, content: BODY }),
    ).resolves.toBe(undefined);
  });

  test('409 question_outdated when the pause id differs', async () => {
    await expect(
      assertQuestionVersion(1, 8, { pauseTransitionId: 7, content: BODY }),
    ).rejects.toMatchObject({ code: 'question_outdated' });
  });

  test('409 question_outdated when the body differs (or is gone)', async () => {
    await expect(
      assertQuestionVersion(1, 7, { pauseTransitionId: 7, content: `${BODY}x` }),
    ).rejects.toMatchObject({ code: 'question_outdated' });
    mockReadWorkflowFile.mockResolvedValue(null);
    await expect(
      assertQuestionVersion(1, 7, { pauseTransitionId: 7, content: BODY }),
    ).rejects.toMatchObject({ code: 'question_outdated' });
  });
});

describe('applyQuestionAnswerByKind with expectedQuestion', () => {
  test('a matching version is answered as before', async () => {
    mockFindFirstTransition.mockResolvedValue(pause(7));
    const r = await answer({ pauseTransitionId: 7, content: BODY });
    expect(r.toStatus).toBe('plan_created');
    expect(mockApplyResume).toHaveBeenCalledTimes(1);
  });

  test('a replaced question body is refused before the answer is claimed', async () => {
    mockFindFirstTransition.mockResolvedValue(pause(7));
    mockReadWorkflowFile.mockResolvedValue(
      '# 新しい質問\nprisma/schema/task.prisma を変えてよいか',
    );
    await expect(answer({ pauseTransitionId: 7, content: BODY })).rejects.toMatchObject({
      code: 'question_outdated',
    });
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockApplyResume).not.toHaveBeenCalled();
  });

  test('a newer pause is refused', async () => {
    mockFindFirstTransition.mockResolvedValue(pause(9));
    await expect(answer({ pauseTransitionId: 7, content: BODY })).rejects.toMatchObject({
      code: 'question_outdated',
    });
  });

  test('the file-split question is guarded too (checked before its route)', async () => {
    mockFindFirstTransition.mockResolvedValue(pause(7, 'task_fit_file_split_question'));
    mockReadWorkflowFile.mockResolvedValue('changed');
    await expect(answer({ pauseTransitionId: 7, content: BODY })).rejects.toMatchObject({
      code: 'question_outdated',
    });
    expect(mockFileSplit).not.toHaveBeenCalled();
  });

  test('without expectedQuestion (a human answer) nothing changes', async () => {
    mockFindFirstTransition.mockResolvedValue(pause(7));
    mockReadWorkflowFile.mockResolvedValue('anything');
    const r = await answer();
    expect(r.toStatus).toBe('plan_created');
  });
});
